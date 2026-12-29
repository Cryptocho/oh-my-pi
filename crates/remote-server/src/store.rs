use std::{
	path::Path,
	sync::{Mutex, MutexGuard},
	time::{SystemTime, UNIX_EPOCH},
};

use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Serialize;
use sha2::{Digest, Sha256};
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Error)]
pub enum StoreError {
	#[error("database error")]
	Database(#[from] rusqlite::Error),
	#[error("invalid request")]
	Invalid,
	#[error("activation code is invalid or expired")]
	ActivationCode,
	#[error("a name is required for this identity")]
	NameRequired,
	#[error("device credential is invalid or revoked")]
	Credential,
	#[error("pairing challenge is invalid or expired")]
	PairingCode,
	#[error("permission denied")]
	Forbidden,
	#[error("device not found")]
	DeviceNotFound,
	#[error("computer is not paired")]
	NotPaired,
	#[error("database lock is unavailable")]
	Lock,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DeviceKind {
	Phone,
	Desktop,
}

impl DeviceKind {
	pub const fn as_str(self) -> &'static str {
		match self {
			Self::Phone => "phone",
			Self::Desktop => "desktop",
		}
	}

	fn parse(value: &str) -> Option<Self> {
		match value {
			"phone" => Some(Self::Phone),
			"desktop" => Some(Self::Desktop),
			_ => None,
		}
	}
}

#[derive(Clone, Debug)]
pub struct Device {
	pub device_id:     String,
	pub identity_id:   String,
	pub identity_slot: i64,
	pub name:          String,
	pub kind:          DeviceKind,
	pub label:         String,
	pub computer:      Option<Computer>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Computer {
	pub computer_id: String,
	pub label:       String,
	pub enabled:     bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceRecord {
	pub device_id:  String,
	pub kind:       String,
	pub label:      String,
	pub created_at: i64,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub computer:   Option<Computer>,
}

#[derive(Clone, Debug)]
pub struct PushTarget {
	pub device_id: String,
	pub topic:     String,
}

#[derive(Clone, Debug)]
pub struct PairedComputer {
	pub computer:          Computer,
	pub desktop_device_id: String,
}

pub struct Store {
	connection: Mutex<Connection>,
}

impl Store {
	pub fn open(path: &Path) -> Result<Self, StoreError> {
		if let Some(parent) = path
			.parent()
			.filter(|parent| !parent.as_os_str().is_empty())
		{
			std::fs::create_dir_all(parent).map_err(|_| StoreError::Invalid)?;
			set_private_directory(parent)?;
		}
		create_private_file(path)?;
		let connection = Connection::open(path)?;
		connection.busy_timeout(std::time::Duration::from_secs(5))?;
		connection.pragma_update(None, "journal_mode", "WAL")?;
		connection.pragma_update(None, "synchronous", "FULL")?;
		connection.pragma_update(None, "foreign_keys", "ON")?;
		connection.execute_batch(
			"
			CREATE TABLE IF NOT EXISTS identities (
				slot INTEGER PRIMARY KEY CHECK (slot IN (1, 2)),
				identity_id TEXT NOT NULL UNIQUE,
				name TEXT
			) STRICT;
			CREATE TABLE IF NOT EXISTS activation_codes (
				slot INTEGER PRIMARY KEY REFERENCES identities(slot) ON DELETE CASCADE,
				verifier BLOB NOT NULL UNIQUE,
				expires_at INTEGER NOT NULL
			) STRICT;
			CREATE TABLE IF NOT EXISTS devices (
				device_id TEXT PRIMARY KEY,
				slot INTEGER NOT NULL REFERENCES identities(slot),
				kind TEXT NOT NULL CHECK (kind IN ('phone', 'desktop')),
				label TEXT NOT NULL,
				credential_hash BLOB NOT NULL UNIQUE,
				created_at INTEGER NOT NULL,
				revoked_at INTEGER
			) STRICT;
			CREATE TABLE IF NOT EXISTS computers (
				computer_id TEXT PRIMARY KEY,
				slot INTEGER NOT NULL REFERENCES identities(slot),
				desktop_device_id TEXT NOT NULL UNIQUE REFERENCES devices(device_id),
				label TEXT NOT NULL,
				enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
				paired_at INTEGER
			) STRICT;
			CREATE TABLE IF NOT EXISTS pairing_challenges (
				verifier BLOB PRIMARY KEY,
				computer_id TEXT NOT NULL REFERENCES computers(computer_id) ON DELETE CASCADE,
				slot INTEGER NOT NULL REFERENCES identities(slot),
				expires_at INTEGER NOT NULL,
				consumed_at INTEGER,
				cancelled_at INTEGER
			) STRICT;
			CREATE TABLE IF NOT EXISTS device_push (
				device_id TEXT PRIMARY KEY REFERENCES devices(device_id) ON DELETE CASCADE,
				topic TEXT NOT NULL
			) STRICT;
			",
		)?;
		Ok(Self { connection: Mutex::new(connection) })
	}

	pub fn issue_activation_code(
		&self,
		slot: i64,
		ttl_ms: i64,
	) -> Result<(String, i64), StoreError> {
		if !(1..=2).contains(&slot) || !(60_000..=30 * 24 * 60 * 60 * 1_000).contains(&ttl_ms) {
			return Err(StoreError::Invalid);
		}
		let mut connection = self.lock()?;
		let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
		let identity_id = tx
			.query_row("SELECT identity_id FROM identities WHERE slot = ?1", [slot], |row| {
				row.get::<_, String>(0)
			})
			.optional()?
			.unwrap_or_else(|| Uuid::new_v4().to_string());
		tx.execute(
			"INSERT INTO identities (slot, identity_id, name) VALUES (?1, ?2, NULL) ON \
			 CONFLICT(slot) DO NOTHING",
			params![slot, identity_id],
		)?;
		let code = new_secret();
		let expires_at = now_ms().saturating_add(ttl_ms);
		tx.execute(
			"INSERT INTO activation_codes (slot, verifier, expires_at) VALUES (?1, ?2, ?3)
			 ON CONFLICT(slot) DO UPDATE SET verifier = excluded.verifier, expires_at = excluded.expires_at",
			params![slot, secret_hash("activation", &code).as_slice(), expires_at],
		)?;
		tx.commit()?;
		Ok((code, expires_at))
	}

	pub fn activate(
		&self,
		code: &str,
		name: &str,
		kind: DeviceKind,
		label: &str,
	) -> Result<(String, Device), StoreError> {
		self.activate_with_optional_name(code, Some(name), kind, label)
	}

	pub fn activate_with_optional_name(
		&self,
		code: &str,
		name: Option<&str>,
		kind: DeviceKind,
		label: &str,
	) -> Result<(String, Device), StoreError> {
		let label = clean_label(label).ok_or(StoreError::Invalid)?;
		if code.is_empty() || code.len() > 128 {
			return Err(StoreError::ActivationCode);
		}
		let mut connection = self.lock()?;
		let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
		let slot = tx
			.query_row(
				"SELECT slot FROM activation_codes WHERE verifier = ?1 AND expires_at > ?2",
				params![secret_hash("activation", code).as_slice(), now_ms()],
				|row| row.get::<_, i64>(0),
			)
			.optional()?
			.ok_or(StoreError::ActivationCode)?;
		let (identity_id, existing_name): (String, Option<String>) =
			tx.query_row("SELECT identity_id, name FROM identities WHERE slot = ?1", [slot], |row| {
				Ok((row.get(0)?, row.get(1)?))
			})?;
		let identity_name = match existing_name {
			Some(name) => name,
			None => clean_label(name.ok_or(StoreError::NameRequired)?).ok_or(StoreError::Invalid)?,
		};
		tx.execute("UPDATE identities SET name = ?2 WHERE slot = ?1 AND name IS NULL", params![
			slot,
			identity_name
		])?;
		let credential = new_secret();
		let device_id = Uuid::new_v4().to_string();
		tx.execute(
			"INSERT INTO devices (device_id, slot, kind, label, credential_hash, created_at)
			 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
			params![
				device_id,
				slot,
				kind.as_str(),
				label,
				secret_hash("device", &credential).as_slice(),
				now_ms()
			],
		)?;
		tx.commit()?;
		Ok((credential, Device {
			device_id,
			identity_id,
			identity_slot: slot,
			name: identity_name,
			kind,
			label,
			computer: None,
		}))
	}

	pub fn authenticate(&self, credential: &str) -> Result<Device, StoreError> {
		if credential.is_empty() || credential.len() > 128 {
			return Err(StoreError::Credential);
		}
		let connection = self.lock()?;
		let row = connection
			.query_row(
				"SELECT d.device_id, i.identity_id, d.slot, i.name, d.kind, d.label
				 FROM devices d JOIN identities i ON i.slot = d.slot
				 WHERE d.credential_hash = ?1 AND d.revoked_at IS NULL",
				[secret_hash("device", credential).as_slice()],
				|row| {
					Ok((
						row.get::<_, String>(0)?,
						row.get::<_, String>(1)?,
						row.get::<_, i64>(2)?,
						row.get::<_, Option<String>>(3)?,
						row.get::<_, String>(4)?,
						row.get::<_, String>(5)?,
					))
				},
			)
			.optional()?
			.ok_or(StoreError::Credential)?;
		let (device_id, identity_id, identity_slot, name, kind, label) = row;
		let kind = DeviceKind::parse(&kind).ok_or(StoreError::Credential)?;
		let computer = computer_for_device(&connection, &device_id)?;
		Ok(Device {
			device_id,
			identity_id,
			identity_slot,
			name: name.unwrap_or_default(),
			kind,
			label,
			computer,
		})
	}

	pub fn ensure_device_active(&self, device_id: &str) -> Result<(), StoreError> {
		let connection = self.lock()?;
		let active = connection.query_row(
			"SELECT EXISTS(
				SELECT 1 FROM devices WHERE device_id = ?1 AND revoked_at IS NULL
			)",
			[device_id],
			|row| row.get::<_, bool>(0),
		)?;
		if active {
			Ok(())
		} else {
			Err(StoreError::Credential)
		}
	}

	pub fn rename_identity(&self, device: &Device, name: &str) -> Result<String, StoreError> {
		if device.kind != DeviceKind::Phone {
			return Err(StoreError::Forbidden);
		}
		let name = clean_label(name).ok_or(StoreError::Invalid)?;
		let mut connection = self.lock()?;
		let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
		let changed = tx.execute(
			"UPDATE identities SET name = ?1
			 WHERE slot = ?2 AND EXISTS (
				SELECT 1 FROM devices
				WHERE device_id = ?3 AND slot = ?2 AND revoked_at IS NULL
			 )",
			params![name, device.identity_slot, device.device_id],
		)?;
		if changed == 0 {
			return Err(StoreError::DeviceNotFound);
		}
		tx.commit()?;
		Ok(name)
	}

	pub fn begin_pairing(
		&self,
		device: &Device,
		label: &str,
	) -> Result<(String, i64, String), StoreError> {
		if device.kind != DeviceKind::Desktop {
			return Err(StoreError::Forbidden);
		}
		let label = clean_label(label).ok_or(StoreError::Invalid)?;
		let mut connection = self.lock()?;
		let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
		let computer_id = tx
			.query_row(
				"SELECT computer_id FROM computers WHERE desktop_device_id = ?1",
				[&device.device_id],
				|row| row.get::<_, String>(0),
			)
			.optional()?
			.unwrap_or_else(|| Uuid::new_v4().to_string());
		tx.execute(
			"INSERT INTO computers (computer_id, slot, desktop_device_id, label, enabled, paired_at)
			 VALUES (?1, ?2, ?3, ?4, 0, NULL)
			 ON CONFLICT(desktop_device_id) DO UPDATE SET label = excluded.label",
			params![computer_id, device.identity_slot, device.device_id, label],
		)?;
		let now = now_ms();
		tx.execute(
			"DELETE FROM pairing_challenges
			 WHERE expires_at <= ?1 OR consumed_at IS NOT NULL OR cancelled_at IS NOT NULL",
			[now],
		)?;
		tx.execute("DELETE FROM pairing_challenges WHERE computer_id = ?1", [&computer_id])?;
		let (code, verifier) = loop {
			let code = new_pairing_code();
			let verifier = secret_hash("pairing", &code);
			let exists = tx.query_row(
				"SELECT EXISTS(SELECT 1 FROM pairing_challenges WHERE verifier = ?1)",
				[verifier.as_slice()],
				|row| row.get::<_, bool>(0),
			)?;
			if !exists {
				break (code, verifier);
			}
		};
		let expires_at = now.saturating_add(5 * 60 * 1_000);
		tx.execute(
			"INSERT INTO pairing_challenges (verifier, computer_id, slot, expires_at)
			 VALUES (?1, ?2, ?3, ?4)",
			params![verifier.as_slice(), computer_id, device.identity_slot, expires_at],
		)?;
		tx.commit()?;
		Ok((code, expires_at, computer_id))
	}

	pub fn confirm_pairing(
		&self,
		device: &Device,
		code: &str,
	) -> Result<PairedComputer, StoreError> {
		if device.kind != DeviceKind::Phone {
			return Err(StoreError::Forbidden);
		}
		if code.len() != 8 || !code.bytes().all(|byte| byte.is_ascii_digit()) {
			return Err(StoreError::PairingCode);
		}
		let mut connection = self.lock()?;
		let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
		let pairing = tx
			.query_row(
				"SELECT computer_id, slot FROM pairing_challenges
				 WHERE verifier = ?1 AND expires_at > ?2 AND consumed_at IS NULL AND cancelled_at IS NULL",
				params![secret_hash("pairing", code).as_slice(), now_ms()],
				|row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
			)
			.optional()?
			.ok_or(StoreError::PairingCode)?;
		if pairing.1 != device.identity_slot {
			return Err(StoreError::PairingCode);
		}
		tx.execute(
			"UPDATE pairing_challenges SET consumed_at = ?2 WHERE verifier = ?1 AND consumed_at IS \
			 NULL",
			params![secret_hash("pairing", code).as_slice(), now_ms()],
		)?;
		tx.execute(
			"UPDATE computers SET enabled = 1, paired_at = ?2 WHERE computer_id = ?1",
			params![pairing.0, now_ms()],
		)?;
		let computer = computer_by_id(&tx, &pairing.0)?.ok_or(StoreError::NotPaired)?;
		let desktop_device_id = tx.query_row(
			"SELECT desktop_device_id FROM computers WHERE computer_id = ?1",
			[&pairing.0],
			|row| row.get(0),
		)?;
		tx.commit()?;
		Ok(PairedComputer { computer, desktop_device_id })
	}

	pub fn cancel_pairing(&self, device: &Device) -> Result<(), StoreError> {
		if device.kind != DeviceKind::Desktop {
			return Err(StoreError::Forbidden);
		}
		let connection = self.lock()?;
		connection.execute(
			"UPDATE pairing_challenges SET cancelled_at = ?2
			 WHERE computer_id IN (SELECT computer_id FROM computers WHERE desktop_device_id = ?1)
			   AND consumed_at IS NULL AND cancelled_at IS NULL",
			params![device.device_id, now_ms()],
		)?;
		Ok(())
	}

	pub fn set_computer_enabled(
		&self,
		device: &Device,
		enabled: bool,
	) -> Result<Computer, StoreError> {
		if device.kind != DeviceKind::Desktop {
			return Err(StoreError::Forbidden);
		}
		let connection = self.lock()?;
		let changed = connection.execute(
			"UPDATE computers SET enabled = ?2
			 WHERE desktop_device_id = ?1 AND paired_at IS NOT NULL",
			params![device.device_id, enabled],
		)?;
		if changed == 0 {
			return Err(StoreError::NotPaired);
		}
		let result =
			computer_for_device(&connection, &device.device_id)?.ok_or(StoreError::NotPaired)?;
		Ok(result)
	}

	pub fn list_devices(&self, device: &Device) -> Result<Vec<DeviceRecord>, StoreError> {
		let connection = self.lock()?;
		let mut statement = connection.prepare(
			"SELECT d.device_id, d.kind, d.label, d.created_at, c.computer_id, c.label, c.enabled
			 FROM devices d LEFT JOIN computers c ON c.desktop_device_id = d.device_id
				AND c.paired_at IS NOT NULL
			 WHERE d.slot = ?1 AND d.revoked_at IS NULL ORDER BY d.created_at, d.device_id",
		)?;
		let rows = statement.query_map([device.identity_slot], |row| {
			let computer_id = row.get::<_, Option<String>>(4)?;
			let computer = computer_id
				.map(|computer_id| {
					Ok::<Computer, rusqlite::Error>(Computer {
						computer_id,
						label: row.get(5)?,
						enabled: row.get(6)?,
					})
				})
				.transpose()?;
			Ok(DeviceRecord {
				device_id: row.get(0)?,
				kind: row.get(1)?,
				label: row.get(2)?,
				created_at: row.get(3)?,
				computer,
			})
		})?;
		rows
			.collect::<Result<Vec<_>, _>>()
			.map_err(StoreError::from)
	}

	pub fn revoke_device(
		&self,
		device: &Device,
		target_device_id: &str,
	) -> Result<String, StoreError> {
		let mut connection = self.lock()?;
		let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
		let identity_id = tx
			.query_row(
				"SELECT i.identity_id FROM devices d JOIN identities i ON i.slot = d.slot
				 WHERE d.device_id = ?1 AND d.slot = ?2",
				params![target_device_id, device.identity_slot],
				|row| row.get::<_, String>(0),
			)
			.optional()?
			.ok_or(StoreError::DeviceNotFound)?;
		let changed = tx.execute(
			"UPDATE devices SET revoked_at = ?2 WHERE device_id = ?1 AND revoked_at IS NULL",
			params![target_device_id, now_ms()],
		)?;
		if changed > 0 {
			tx.execute("DELETE FROM device_push WHERE device_id = ?1", [target_device_id])?;
			tx.execute("UPDATE computers SET enabled = 0 WHERE desktop_device_id = ?1", [
				target_device_id,
			])?;
			tx.execute(
				"UPDATE pairing_challenges SET cancelled_at = ?2
				 WHERE computer_id IN (SELECT computer_id FROM computers WHERE desktop_device_id = ?1)
				   AND consumed_at IS NULL AND cancelled_at IS NULL",
				params![target_device_id, now_ms()],
			)?;
		}
		tx.commit()?;
		Ok(identity_id)
	}

	pub fn revoke_device_admin(&self, target_device_id: &str) -> Result<String, StoreError> {
		let mut connection = self.lock()?;
		let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
		let identity_id = tx
			.query_row(
				"SELECT i.identity_id FROM devices d JOIN identities i ON i.slot = d.slot WHERE \
				 d.device_id = ?1",
				[target_device_id],
				|row| row.get::<_, String>(0),
			)
			.optional()?
			.ok_or(StoreError::DeviceNotFound)?;
		let changed = tx.execute(
			"UPDATE devices SET revoked_at = ?2 WHERE device_id = ?1 AND revoked_at IS NULL",
			params![target_device_id, now_ms()],
		)?;
		if changed > 0 {
			tx.execute("DELETE FROM device_push WHERE device_id = ?1", [target_device_id])?;
			tx.execute("UPDATE computers SET enabled = 0 WHERE desktop_device_id = ?1", [
				target_device_id,
			])?;
			tx.execute(
				"UPDATE pairing_challenges SET cancelled_at = ?2
				 WHERE computer_id IN (SELECT computer_id FROM computers WHERE desktop_device_id = ?1)
				   AND consumed_at IS NULL AND cancelled_at IS NULL",
				params![target_device_id, now_ms()],
			)?;
		}
		tx.commit()?;
		Ok(identity_id)
	}

	pub fn operator_devices(&self) -> Result<Vec<OperatorDeviceRecord>, StoreError> {
		let connection = self.lock()?;
		let mut statement = connection.prepare(
			"SELECT i.slot, i.name, d.device_id, d.kind, d.label, d.created_at, d.revoked_at,
			        c.computer_id, c.label, c.enabled
			 FROM devices d JOIN identities i ON i.slot = d.slot
			 LEFT JOIN computers c ON c.desktop_device_id = d.device_id
			 ORDER BY i.slot, d.created_at, d.device_id",
		)?;
		let rows = statement.query_map([], |row| {
			let computer_id = row.get::<_, Option<String>>(7)?;
			let computer = computer_id
				.map(|computer_id| {
					Ok::<Computer, rusqlite::Error>(Computer {
						computer_id,
						label: row.get(8)?,
						enabled: row.get(9)?,
					})
				})
				.transpose()?;
			Ok(OperatorDeviceRecord {
				identity_slot: row.get(0)?,
				identity_name: row.get(1)?,
				device_id: row.get(2)?,
				kind: row.get(3)?,
				label: row.get(4)?,
				created_at: row.get(5)?,
				revoked: row.get::<_, Option<i64>>(6)?.is_some(),
				computer,
			})
		})?;
		rows
			.collect::<Result<Vec<_>, _>>()
			.map_err(StoreError::from)
	}

	pub fn set_push_topic(&self, device: &Device, topic: Option<&str>) -> Result<(), StoreError> {
		if device.kind != DeviceKind::Phone {
			return Err(StoreError::Forbidden);
		}
		let connection = self.lock()?;
		match topic {
			Some(topic) => {
				let changed = connection.execute(
					"INSERT INTO device_push (device_id, topic)
					 SELECT device_id, ?2 FROM devices WHERE device_id = ?1 AND revoked_at IS NULL
					 ON CONFLICT(device_id) DO UPDATE SET topic = excluded.topic",
					params![device.device_id, topic],
				)?;
				if changed == 0 {
					return Err(StoreError::Credential);
				}
			},
			None => {
				connection
					.execute("DELETE FROM device_push WHERE device_id = ?1", [&device.device_id])?;
			},
		}
		Ok(())
	}

	pub fn push_targets(
		&self,
		actor: &Device,
		recipient: &str,
		device_id: Option<&str>,
	) -> Result<Vec<PushTarget>, StoreError> {
		let connection = self.lock()?;
		let sql = match recipient {
			"all" => {
				"SELECT dp.device_id, dp.topic FROM device_push dp JOIN devices d ON d.device_id = \
				 dp.device_id
				 WHERE d.revoked_at IS NULL AND d.kind = 'phone'"
			},
			"owner" => {
				"SELECT dp.device_id, dp.topic FROM device_push dp JOIN devices d ON d.device_id = \
				 dp.device_id
				 WHERE d.slot = ?1 AND d.revoked_at IS NULL AND d.kind = 'phone'"
			},
			"device" => {
				"SELECT dp.device_id, dp.topic FROM device_push dp JOIN devices d ON d.device_id = \
				 dp.device_id
				 WHERE d.device_id = ?1 AND d.revoked_at IS NULL AND d.kind = 'phone'"
			},
			_ => return Err(StoreError::Invalid),
		};
		let mut statement = connection.prepare(sql)?;
		let rows = match recipient {
			"all" => statement.query_map([], push_target_row)?,
			"owner" => statement.query_map([actor.identity_slot], push_target_row)?,
			"device" => {
				statement.query_map([device_id.ok_or(StoreError::Invalid)?], push_target_row)?
			},
			_ => return Err(StoreError::Invalid),
		};
		rows
			.collect::<Result<Vec<_>, _>>()
			.map_err(StoreError::from)
	}

	pub fn is_active_phone(&self, device_id: &str) -> Result<bool, StoreError> {
		let connection = self.lock()?;
		connection
			.query_row(
				"SELECT EXISTS(SELECT 1 FROM devices WHERE device_id = ?1 AND kind = 'phone' AND \
				 revoked_at IS NULL)",
				[device_id],
				|row| row.get(0),
			)
			.map_err(StoreError::from)
	}

	fn lock(&self) -> Result<MutexGuard<'_, Connection>, StoreError> {
		self.connection.lock().map_err(|_| StoreError::Lock)
	}
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OperatorDeviceRecord {
	pub identity_slot: i64,
	pub identity_name: Option<String>,
	pub device_id:     String,
	pub kind:          String,
	pub label:         String,
	pub created_at:    i64,
	pub revoked:       bool,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub computer:      Option<Computer>,
}

fn push_target_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<PushTarget> {
	Ok(PushTarget { device_id: row.get(0)?, topic: row.get(1)? })
}

fn computer_for_device(
	connection: &Connection,
	device_id: &str,
) -> Result<Option<Computer>, StoreError> {
	connection
		.query_row(
			"SELECT computer_id, label, enabled FROM computers WHERE desktop_device_id = ?1 AND \
			 paired_at IS NOT NULL",
			[device_id],
			|row| {
				Ok(Computer {
					computer_id: row.get(0)?,
					label:       row.get(1)?,
					enabled:     row.get(2)?,
				})
			},
		)
		.optional()
		.map_err(StoreError::from)
}

fn computer_by_id(
	connection: &Connection,
	computer_id: &str,
) -> Result<Option<Computer>, StoreError> {
	connection
		.query_row(
			"SELECT computer_id, label, enabled FROM computers WHERE computer_id = ?1",
			[computer_id],
			|row| {
				Ok(Computer {
					computer_id: row.get(0)?,
					label:       row.get(1)?,
					enabled:     row.get(2)?,
				})
			},
		)
		.optional()
		.map_err(StoreError::from)
}

fn clean_label(value: &str) -> Option<String> {
	let value = value.trim();
	(!value.is_empty() && value.len() <= 128 && !value.chars().any(char::is_control))
		.then(|| value.to_owned())
}

fn new_secret() -> String {
	Uuid::new_v4().simple().to_string()
}

fn new_pairing_code() -> String {
	const CODE_SPACE: u64 = 100_000_000;
	const RANDOM_SPACE: u64 = u32::MAX as u64 + 1;
	const ACCEPT_BELOW: u64 = RANDOM_SPACE - RANDOM_SPACE % CODE_SPACE;
	loop {
		let bytes = Uuid::new_v4().into_bytes();
		let random = u64::from(u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]));
		if random < ACCEPT_BELOW {
			return format!("{:08}", random % CODE_SPACE);
		}
	}
}

fn secret_hash(kind: &str, secret: &str) -> [u8; 32] {
	let mut hasher = Sha256::new();
	hasher.update(b"omp-remote-v1\0");
	hasher.update(kind.as_bytes());
	hasher.update([0]);
	hasher.update(secret.as_bytes());
	hasher.finalize().into()
}

pub fn now_ms() -> i64 {
	SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.unwrap_or_default()
		.as_millis()
		.min(i64::MAX as u128) as i64
}

#[cfg(unix)]
fn create_private_file(path: &Path) -> Result<(), StoreError> {
	use std::{
		fs,
		fs::OpenOptions,
		os::unix::fs::{OpenOptionsExt, PermissionsExt},
	};
	if !path.exists() {
		OpenOptions::new()
			.write(true)
			.create_new(true)
			.mode(0o600)
			.open(path)
			.map_err(|_| StoreError::Invalid)?;
	}
	fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(|_| StoreError::Invalid)
}

#[cfg(not(unix))]
fn create_private_file(path: &Path) -> Result<(), StoreError> {
	if !path.exists() {
		std::fs::File::create(path).map_err(|_| StoreError::Invalid)?;
	}
	Ok(())
}

#[cfg(unix)]
fn set_private_directory(path: &Path) -> Result<(), StoreError> {
	use std::os::unix::fs::PermissionsExt;
	std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
		.map_err(|_| StoreError::Invalid)
}

#[cfg(not(unix))]
fn set_private_directory(_path: &Path) -> Result<(), StoreError> {
	Ok(())
}

#[cfg(test)]
mod tests {
	use std::sync::Arc;

	use tempfile::TempDir;

	use super::*;

	fn store() -> (TempDir, Store) {
		let root = TempDir::new().expect("temporary database directory");
		let store = Store::open(&root.path().join("remote.sqlite3")).expect("open test database");
		(root, store)
	}

	#[test]
	fn activation_code_reuse_binds_devices_to_one_slot_and_replacement_revokes_old_code() {
		let (_root, store) = store();
		let (old_code, _) = store
			.issue_activation_code(1, 60_000)
			.expect("issue initial code");
		let (_, first_phone) = store
			.activate(&old_code, "Alice", DeviceKind::Phone, "Phone")
			.expect("activate first device");
		let (_, second_device) = store
			.activate(&old_code, "Ignored name", DeviceKind::Desktop, "Computer")
			.expect("reuse code for same identity");
		assert_eq!(first_phone.identity_id, second_device.identity_id);
		assert_eq!(second_device.name, "Alice");
		assert_eq!(second_device.identity_slot, 1);

		let (replacement, _) = store
			.issue_activation_code(1, 60_000)
			.expect("replace code");
		assert!(matches!(
			store.activate(&old_code, "Alice", DeviceKind::Phone, "Old phone"),
			Err(StoreError::ActivationCode)
		));
		let (_, replacement_device) = store
			.activate(&replacement, "Alice", DeviceKind::Phone, "New phone")
			.expect("redeem replacement code");
		assert_eq!(replacement_device.identity_id, first_phone.identity_id);

		let (other_slot, _) = store
			.issue_activation_code(2, 60_000)
			.expect("issue second slot");
		let (_, other_identity) = store
			.activate(&other_slot, "Bob", DeviceKind::Phone, "Phone")
			.expect("activate second identity");
		assert_ne!(other_identity.identity_id, first_phone.identity_id);
	}

	#[test]
	fn missing_name_keeps_a_valid_activation_retryable_and_existing_names_are_authoritative() {
		let (_root, store) = store();
		let (code, _) = store
			.issue_activation_code(1, 60_000)
			.expect("issue identity code");

		assert!(matches!(
			store.activate_with_optional_name("invalid-code", None, DeviceKind::Desktop, "Computer"),
			Err(StoreError::ActivationCode)
		));
		assert!(matches!(
			store.activate_with_optional_name(&code, None, DeviceKind::Desktop, "Computer"),
			Err(StoreError::NameRequired)
		));
		{
			let connection = store.lock().expect("lock test database");
			assert_eq!(
				connection
					.query_row("SELECT name FROM identities WHERE slot = 1", [], |row| row
						.get::<_, Option<String>>(0))
					.expect("read identity name"),
				None
			);
			assert_eq!(
				connection
					.query_row("SELECT COUNT(*) FROM devices", [], |row| row.get::<_, i64>(0))
					.expect("count devices"),
				0
			);
		}

		let (_, first) = store
			.activate_with_optional_name(&code, Some("Alice"), DeviceKind::Desktop, "First")
			.expect("retry with name");
		let (_, second) = store
			.activate_with_optional_name(&code, None, DeviceKind::Desktop, "Second")
			.expect("reuse identity without asking for its name");
		assert_eq!(second.name, "Alice");
		assert_eq!(second.identity_id, first.identity_id);
	}

	#[test]
	fn identity_name_can_be_renamed_by_an_active_phone_only() {
		let (_root, store) = store();
		let (code, _) = store
			.issue_activation_code(1, 60_000)
			.expect("issue identity code");
		let (phone_credential, phone) = store
			.activate(&code, "Alice", DeviceKind::Phone, "Phone")
			.expect("activate phone");
		let (desktop_credential, desktop) = store
			.activate_with_optional_name(&code, None, DeviceKind::Desktop, "Computer")
			.expect("activate desktop");

		assert!(matches!(store.rename_identity(&desktop, "Not allowed"), Err(StoreError::Forbidden)));
		assert!(matches!(store.rename_identity(&phone, "  "), Err(StoreError::Invalid)));
		assert_eq!(
			store
				.rename_identity(&phone, " cryptocho ")
				.expect("rename identity"),
			"cryptocho"
		);
		assert_eq!(
			store
				.authenticate(&phone_credential)
				.expect("reauth phone")
				.name,
			"cryptocho"
		);
		assert_eq!(
			store
				.authenticate(&desktop_credential)
				.expect("reauth desktop")
				.name,
			"cryptocho"
		);
		assert!(matches!(
			store.rename_identity(&Device { device_id: "revoked".into(), ..phone }, "Alice"),
			Err(StoreError::DeviceNotFound)
		));
	}

	#[test]
	fn concurrent_code_redemption_never_crosses_identity_slots() {
		let (_root, store) = store();
		let store = Arc::new(store);
		let (code, _) = store.issue_activation_code(1, 60_000).expect("issue code");
		let threads = (0..8)
			.map(|index| {
				let store = store.clone();
				let code = code.clone();
				std::thread::spawn(move || {
					store
						.activate(&code, "Alice", DeviceKind::Phone, &format!("Phone {index}"))
						.expect("redeem shared code")
						.1
				})
			})
			.collect::<Vec<_>>();
		let devices = threads
			.into_iter()
			.map(|thread| thread.join().expect("activation thread"))
			.collect::<Vec<_>>();
		assert!(devices.iter().all(|device| device.identity_slot == 1));
		assert!(
			devices
				.iter()
				.all(|device| device.identity_id == devices[0].identity_id)
		);
		assert_eq!(
			devices
				.iter()
				.map(|device| &device.device_id)
				.collect::<std::collections::HashSet<_>>()
				.len(),
			8
		);
	}

	#[test]
	fn pairing_is_same_identity_only_and_consumes_the_challenge_once() {
		let (_root, store) = store();
		let (code, _) = store
			.issue_activation_code(1, 60_000)
			.expect("issue identity one code");
		let (desktop_token, desktop) = store
			.activate(&code, "Alice", DeviceKind::Desktop, "Workstation")
			.expect("activate desktop");
		let (phone_token, phone) = store
			.activate(&code, "Alice", DeviceKind::Phone, "Phone")
			.expect("activate phone");
		let (_, other_identity) = {
			let (other_code, _) = store
				.issue_activation_code(2, 60_000)
				.expect("issue identity two code");
			store
				.activate(&other_code, "Bob", DeviceKind::Phone, "Phone")
				.expect("activate other identity")
		};

		let (challenge, ..) = store
			.begin_pairing(&desktop, "Workstation")
			.expect("start pairing");
		assert_eq!(challenge.len(), 8);
		assert!(challenge.bytes().all(|byte| byte.is_ascii_digit()));
		assert!(matches!(
			store.confirm_pairing(&other_identity, &challenge),
			Err(StoreError::PairingCode)
		));
		let paired = store
			.confirm_pairing(&phone, &challenge)
			.expect("confirm same-identity pairing");
		assert!(paired.computer.enabled);
		assert_eq!(
			store
				.authenticate(&desktop_token)
				.expect("desktop auth")
				.computer,
			Some(paired.computer)
		);
		assert!(matches!(store.confirm_pairing(&phone, &challenge), Err(StoreError::PairingCode)));
		assert!(store.authenticate(&phone_token).is_ok());
	}

	#[test]
	fn active_pairing_codes_are_unique_and_replaced_codes_cannot_pair() {
		let (_root, store) = store();
		let (activation_code, _) = store
			.issue_activation_code(1, 60_000)
			.expect("issue identity code");
		let (_, first_desktop) = store
			.activate(&activation_code, "Alice", DeviceKind::Desktop, "First")
			.expect("activate first desktop");
		let (_, second_desktop) = store
			.activate(&activation_code, "Alice", DeviceKind::Desktop, "Second")
			.expect("activate second desktop");
		let (_, phone) = store
			.activate(&activation_code, "Alice", DeviceKind::Phone, "Phone")
			.expect("activate phone");
		let (first_code, ..) = store
			.begin_pairing(&first_desktop, "First")
			.expect("begin first pairing");
		let (second_code, ..) = store
			.begin_pairing(&second_desktop, "Second")
			.expect("begin second pairing");
		assert_ne!(first_code, second_code);
		let (replacement_code, ..) = store
			.begin_pairing(&first_desktop, "First")
			.expect("replace first pairing");
		assert_ne!(first_code, replacement_code);
		assert!(matches!(store.confirm_pairing(&phone, &first_code), Err(StoreError::PairingCode)));
		let paired = store
			.confirm_pairing(&phone, &replacement_code)
			.expect("confirm replacement");
		assert!(paired.computer.enabled);
	}

	#[test]
	fn device_listing_distinguishes_unpaired_from_disabled_paired_computers() {
		let (_root, store) = store();
		let (activation_code, _) = store
			.issue_activation_code(1, 60_000)
			.expect("issue identity code");
		let (_, desktop) = store
			.activate(&activation_code, "Alice", DeviceKind::Desktop, "Workstation")
			.expect("activate desktop");
		let (_, phone) = store
			.activate(&activation_code, "Alice", DeviceKind::Phone, "Phone")
			.expect("activate phone");
		let (pairing_code, ..) = store
			.begin_pairing(&desktop, "Workstation")
			.expect("begin pairing");
		let unpaired_devices = store.list_devices(&phone).expect("list unpaired device");
		let desktop_record = unpaired_devices
			.iter()
			.find(|record| record.device_id == desktop.device_id)
			.expect("desktop listed");
		assert!(desktop_record.computer.is_none());

		let paired = store
			.confirm_pairing(&phone, &pairing_code)
			.expect("pair computer");
		assert!(paired.computer.enabled);
		let disabled = store
			.set_computer_enabled(&desktop, false)
			.expect("disable remote access");
		assert!(!disabled.enabled);
		let disabled_devices = store
			.list_devices(&phone)
			.expect("list disabled paired computer");
		let desktop_record = disabled_devices
			.iter()
			.find(|record| record.device_id == desktop.device_id)
			.expect("desktop remains listed");
		assert_eq!(desktop_record.computer, Some(disabled));
	}

	#[test]
	fn revocation_removes_push_topic_and_rejects_future_authentication() {
		let (_root, store) = store();
		let (code, _) = store
			.issue_activation_code(1, 60_000)
			.expect("issue identity code");
		let (desktop_token, desktop) = store
			.activate(&code, "Alice", DeviceKind::Desktop, "Workstation")
			.expect("activate desktop");
		let (phone_token, phone) = store
			.activate(&code, "Alice", DeviceKind::Phone, "Phone")
			.expect("activate phone");
		let (another_phone_token, another_phone) = store
			.activate(&code, "Alice", DeviceKind::Phone, "Tablet")
			.expect("activate second phone");
		store
			.set_push_topic(&phone, Some("upAbCdEf012345"))
			.expect("store topic");
		store
			.set_push_topic(&another_phone, Some("upZyXwVu987654"))
			.expect("store second topic");
		assert_eq!(
			store
				.push_targets(&desktop, "owner", None)
				.expect("select pushes")
				.len(),
			2
		);
		assert_eq!(
			store
				.push_targets(&desktop, "device", Some(&another_phone.device_id))
				.expect("select one device")
				.into_iter()
				.map(|target| target.topic)
				.collect::<Vec<_>>(),
			vec!["upZyXwVu987654"]
		);
		let identity_id = store
			.revoke_device(&desktop, &phone.device_id)
			.expect("revoke phone");
		assert_eq!(identity_id, desktop.identity_id);
		assert!(matches!(store.authenticate(&phone_token), Err(StoreError::Credential)));
		assert_eq!(
			store
				.push_targets(&desktop, "owner", None)
				.expect("select pushes")
				.len(),
			1
		);
		assert!(store.authenticate(&desktop_token).is_ok());
		assert!(store.authenticate(&another_phone_token).is_ok());
	}
}
