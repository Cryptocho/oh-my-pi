use std::{
	collections::{HashMap, HashSet},
	net::{IpAddr, SocketAddr},
	path::Path,
	sync::{
		Arc, Mutex,
		atomic::{AtomicBool, AtomicUsize, Ordering},
	},
	time::{Duration, Instant},
};

use axum::{
	Router,
	extract::{
		ConnectInfo, State as AxumState,
		ws::{Message, WebSocket, WebSocketUpgrade},
	},
	http::{HeaderValue, StatusCode, header},
	response::IntoResponse,
	routing::get,
};
use futures::SinkExt;
use reqwest::redirect::Policy;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use url::Url;
use uuid::Uuid;

use crate::{
	config::{Config, ConfigError},
	store::{Computer, Device, DeviceKind, PushTarget, Store, StoreError, now_ms},
};

const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;
const MAX_IMAGE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_FILE_BYTES: u64 = MAX_IMAGE_BYTES;
const MAX_TRANSFER_REFERENCES: usize = 32;
const MAX_IMAGE_CHUNK_BYTES: usize = 128 * 1024;
const MAX_IMAGE_CHUNK_BASE64_BYTES: usize = MAX_IMAGE_CHUNK_BYTES.div_ceil(3) * 4;
const MAX_BLOCK_TEXT_CHUNK_BYTES: u64 = 64 * 1024;
const MAX_REPORT_RESPONSE_BYTES: usize = 256 * 1024;
const MAX_BTW_QUESTION_BYTES: usize = 64 * 1024;
const MAX_BTW_IMAGE_REFERENCES: usize = 32;
const MAX_PROJECT_FILES_PAGE: usize = 100;
const MAX_PROJECT_FILE_PATH_BYTES: usize = 4096;
const MAX_PROJECT_FILE_CURSOR_CHARS: usize = 256;
const MAX_PROJECT_FILE_NAME_BYTES: usize = 255;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const MAX_CONNECTIONS: usize = 64;
const MAX_INSTANCES: usize = 256;
const MAX_PENDING_ROUTES: usize = 4096;
const PENDING_ROUTE_TTL: Duration = Duration::from_mins(5);
const MAX_LAUNCHERS: usize = MAX_CONNECTIONS;
const MAX_PENDING_LAUNCHES: usize = 256;
const MAX_LAUNCH_HISTORY: usize = 2048;
const MAX_LAUNCH_PROJECTS: usize = 64;
const MAX_LAUNCH_MODELS: usize = 1024;
const MAX_LAUNCH_EFFORTS: usize = 128;
const MAX_LAUNCH_DIRECTORY_PAGE: usize = 100;
// 64 catalogs at this cap leave 256 KiB for launcher metadata in a 4 MiB list
// frame.
const MAX_LAUNCH_REGISTRATION_BYTES: usize = 60 * 1024;
const MAX_QUEUED_BYTES: usize = 4 * 1024 * 1024;
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);
const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(45);
const LAUNCH_REQUEST_TTL_MS: i64 = 30 * 1_000;
const LAUNCH_DIRECTORY_REQUEST_TTL_MS: i64 = 30 * 1_000;
const LAUNCH_DIRECTORY_SELECTION_TTL_MS: i64 = 10 * 60 * 1_000;
const LAUNCH_RESULT_TTL_MS: i64 = 10 * 60 * 1_000;
const MAX_ACTIVATION_ATTEMPTS: u32 = 12;
const MAX_FAILED_AUTH: u32 = 12;
const MAX_FAILED_PAIRING: u32 = 5;
const AUTH_WINDOW_MS: i64 = 10 * 60 * 1_000;

pub struct Relay {
	store:              Arc<Store>,
	state:              Mutex<State>,
	push_origin:        Option<Url>,
	push_tx:            mpsc::Sender<PushBatch>,
	activation_limiter: RateLimiter,
	auth_limiter:       RateLimiter,
	pairing_limiter:    RateLimiter,
}

#[derive(Default)]
struct State {
	connections:          HashMap<String, Client>,
	instances:            HashMap<String, InstanceRecord>,
	launchers:            HashMap<String, LauncherRecord>,
	pending_directories:  HashMap<String, PendingDirectoryRequest>,
	directory_selections: HashMap<String, DirectorySelection>,
	pending_routes:       HashMap<(String, String), PendingRoute>,
	pending_launches:     HashMap<String, PendingLaunch>,
	launch_history:       HashMap<String, LaunchTerminal>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RouteKind {
	Session,
	Report,
	QuotaReset,
	BlockText,
	FileDownload,
	ProjectFiles,
	ResumeSessions,
	ResumeSession,
}

#[derive(Clone)]
struct PendingRoute {
	instance_id:           String,
	desktop_connection_id: String,
	kind:                  RouteKind,
	operation:             Option<String>,
	started_at:            Instant,
}

#[derive(Clone)]
struct Client {
	device:              Device,
	outbound:            Outbound,
	cancellation:        CancellationToken,
	registered_instance: Option<String>,
	registered_launcher: bool,
	subscription:        Option<Subscription>,
	watching_instances:  bool,
	watching_launchers:  bool,
}

#[derive(Clone)]
struct Subscription {
	instance_id: String,
	session_id:  String,
}

#[derive(Clone)]
struct InstanceRecord {
	instance_id:   String,
	connection_id: String,
	computer:      Computer,
	owner_id:      String,
	owner_name:    String,
	status:        Value,
	online:        bool,
	last_seen_ms:  i64,
}

#[derive(Clone)]
struct LaunchProject {
	project_id:       String,
	label:            String,
	models:           Vec<String>,
	efforts_by_model: HashMap<String, Vec<String>>,
}

#[derive(Clone)]
struct LauncherRecord {
	connection_id:  String,
	computer:       Computer,
	owner_id:       String,
	owner_name:     String,
	directory_mode: String,
	projects:       Vec<LaunchProject>,
}

#[derive(Clone)]
struct PendingDirectoryRequest {
	request_id:              String,
	computer_id:             String,
	launcher_connection_id:  String,
	requester_connection_id: String,
	requester_device_id:     String,
	requester_identity_id:   String,
	action:                  String,
	expires_at:              i64,
}

#[derive(Clone)]
struct DirectorySelection {
	computer_id:            String,
	launcher_connection_id: String,
	owner_id:               String,
	models:                 Vec<String>,
	efforts_by_model:       HashMap<String, Vec<String>>,
	expires_at:             i64,
}

#[derive(Clone)]
struct PendingLaunch {
	request_id:              String,
	computer_id:             String,
	requester_connection_id: String,
	launcher_connection_id:  String,
	existing_instance_ids:   HashSet<String>,
	existing_session_ids:    HashSet<String>,
	requester_identity_id:   String,
	requester_device_id:     String,
	requester_name:          String,
	owner_id:                String,
	project_id:              Option<String>,
	directory_id:            Option<String>,
	model:                   Option<String>,
	effort:                  Option<String>,
	expires_at:              i64,
	start_result:            Option<Value>,
	notified_owner:          bool,
	decision:                Option<String>,
}

#[derive(Clone)]
struct LaunchTerminal {
	computer_id:         String,
	requester_device_id: String,
	owner_id:            String,
	requester_result:    Value,
	owner_result:        Value,
	expires_at:          i64,
}

#[derive(Clone)]
struct Outbound {
	sender:       mpsc::Sender<QueuedMessage>,
	queued_bytes: Arc<AtomicUsize>,
	cancellation: CancellationToken,
	closing:      Arc<AtomicBool>,
}

struct QueuedMessage {
	message:          Message,
	bytes:            usize,
	queued_bytes:     Arc<AtomicUsize>,
	close_after_send: bool,
}

struct PushBatch {
	urls: Vec<Url>,
	body: String,
}

#[derive(Default)]
struct RateLimiter {
	entries: Mutex<HashMap<IpAddr, RateEntry>>,
}

#[derive(Clone, Copy)]
struct RateEntry {
	window_start: i64,
	counted:      u32,
	reserved:     u32,
}

impl Relay {
	pub fn new(store: Arc<Store>, push_origin: Option<Url>) -> Result<Arc<Self>, reqwest::Error> {
		install_tls_crypto_provider();
		let push_client = reqwest::Client::builder()
			.redirect(Policy::none())
			.connect_timeout(Duration::from_secs(2))
			.timeout(Duration::from_secs(4))
			.build()?;
		let (push_tx, push_rx) = mpsc::channel(64);
		tokio::spawn(run_push_worker(push_client, push_rx));
		let relay = Arc::new(Self {
			store,
			state: Mutex::new(State::default()),
			push_origin,
			push_tx,
			activation_limiter: RateLimiter::default(),
			auth_limiter: RateLimiter::default(),
			pairing_limiter: RateLimiter::default(),
		});
		let weak_relay = Arc::downgrade(&relay);
		tokio::spawn(async move {
			let mut interval = tokio::time::interval(Duration::from_secs(1));
			loop {
				interval.tick().await;
				let Some(relay) = weak_relay.upgrade() else {
					break;
				};
				relay.expire_launch_requests(now_ms());
				relay.expire_pending_routes(Instant::now());
			}
		});
		Ok(relay)
	}

	#[cfg(test)]
	fn register_connection(&self, connection_id: &str, client: Client) -> bool {
		let Ok(mut state) = self.state.lock() else {
			return false;
		};
		if state.connections.len() >= MAX_CONNECTIONS {
			return false;
		}
		state.connections.insert(connection_id.to_owned(), client);
		true
	}

	fn register_authenticated_connection(
		&self,
		connection_id: &str,
		client: Client,
	) -> Result<bool, StoreError> {
		let mut state = self.state.lock().map_err(|_| StoreError::Lock)?;
		self.store.ensure_device_active(&client.device.device_id)?;
		if state.connections.len() >= MAX_CONNECTIONS {
			return Ok(false);
		}
		state.connections.insert(connection_id.to_owned(), client);
		Ok(true)
	}

	fn expire_pending_routes(&self, now: Instant) {
		let Ok(mut state) = self.state.lock() else {
			return;
		};
		state.pending_routes.retain(|_, route| {
			now.checked_duration_since(route.started_at)
				.is_none_or(|elapsed| elapsed < PENDING_ROUTE_TTL)
		});
	}

	fn get_client(&self, connection_id: &str) -> Option<Client> {
		self
			.state
			.lock()
			.ok()?
			.connections
			.get(connection_id)
			.cloned()
	}

	fn enqueue(&self, connection_id: &str, message: Value) -> bool {
		let Some(client) = self.get_client(connection_id) else {
			return false;
		};
		client.outbound.send(message)
	}

	fn remove_pending_route(&self, connection_id: &str, payload: &Value) {
		let Some(request_id) = message_id_key(payload) else {
			return;
		};
		if let Ok(mut state) = self.state.lock() {
			state
				.pending_routes
				.remove(&(connection_id.to_owned(), request_id));
		}
	}

	fn send_to_device(&self, device_id: &str, message: Value) {
		let clients = self.state.lock().map_or_else(
			|_| Vec::new(),
			|state| {
				state
					.connections
					.iter()
					.filter(|(_, client)| client.device.device_id == device_id)
					.map(|(id, client)| (id.clone(), client.outbound.clone()))
					.collect::<Vec<_>>()
			},
		);
		for (_, outbound) in clients {
			outbound.send(message.clone());
		}
	}

	fn send_computer_update(&self, device_id: &str, requester_id: &str, computer: &Computer) {
		let peers = self.state.lock().map_or_else(
			|_| Vec::new(),
			|state| {
				state
					.connections
					.iter()
					.filter(|(id, client)| *id != requester_id && client.device.device_id == device_id)
					.map(|(_, client)| client.outbound.clone())
					.collect::<Vec<_>>()
			},
		);
		let message = json!({"v":1,"type":"computer","computer":computer});
		for outbound in peers {
			outbound.send(message.clone());
		}
	}

	fn update_device_computer(&self, device_id: &str, computer: Option<Computer>) {
		if let Ok(mut state) = self.state.lock() {
			for client in state
				.connections
				.values_mut()
				.filter(|client| client.device.device_id == device_id)
			{
				client.device.computer.clone_from(&computer);
			}
		}
	}

	fn update_identity_name(&self, identity_id: &str, name: &str) {
		let (outbounds, instance_ids, launcher_ids) = {
			let Ok(mut state) = self.state.lock() else {
				return;
			};
			let mut outbounds = Vec::new();
			for client in state
				.connections
				.values_mut()
				.filter(|client| client.device.identity_id == identity_id)
			{
				name.clone_into(&mut client.device.name);
				outbounds.push(client.outbound.clone());
			}
			let mut instance_ids = Vec::new();
			for instance in state
				.instances
				.values_mut()
				.filter(|instance| instance.owner_id == identity_id)
			{
				name.clone_into(&mut instance.owner_name);
				instance_ids.push(instance.instance_id.clone());
			}
			let mut launcher_ids = Vec::new();
			for launcher in state
				.launchers
				.values_mut()
				.filter(|launcher| launcher.owner_id == identity_id)
			{
				name.clone_into(&mut launcher.owner_name);
				launcher_ids.push(launcher.computer.computer_id.clone());
			}
			(outbounds, instance_ids, launcher_ids)
		};
		let message = json!({"v":1,"type":"identity_updated","identityId":identity_id,"name":name});
		for outbound in outbounds {
			outbound.send(message.clone());
		}
		for instance_id in instance_ids {
			self.broadcast_instance(&instance_id);
		}
		for computer_id in launcher_ids {
			self.broadcast_launcher_presence(&computer_id, "online");
		}
	}

	fn remove_connection(&self, connection_id: &str) {
		let (offline_event, unsubscribe, launcher_computer_id, pending_launch_ids) = {
			let Ok(mut state) = self.state.lock() else {
				return;
			};
			let Some(removed) = state.connections.remove(connection_id) else {
				return;
			};
			state.pending_routes.retain(|(requester, _), route| {
				requester != connection_id && route.desktop_connection_id != connection_id
			});
			let unsubscribe = if let Some(subscription) = &removed.subscription {
				state
					.instances
					.get(&subscription.instance_id)
					.map(|instance| {
						(
							instance.connection_id.clone(),
							actor_value(&removed, connection_id),
							json!({"type":"unsubscribe"}),
						)
					})
			} else {
				None
			};
			let offline_event = if let Some(instance_id) = &removed.registered_instance {
				let instance = state.instances.get_mut(instance_id).and_then(|instance| {
					if instance.connection_id != connection_id {
						return None;
					}
					instance.online = false;
					instance.last_seen_ms = now_ms();
					Some(instance.clone())
				});
				if instance.is_some() {
					for client in state.connections.values_mut() {
						if client
							.subscription
							.as_ref()
							.is_some_and(|subscription| &subscription.instance_id == instance_id)
						{
							client.subscription = None;
						}
					}
				}
				instance.map(|instance| {
					(
						instance_value(&instance),
						state
							.connections
							.iter()
							.filter(|(_, client)| client.watching_instances)
							.map(|(id, _)| id.clone())
							.collect::<Vec<_>>(),
					)
				})
			} else {
				None
			};
			let launcher_computer_id = state
				.launchers
				.iter()
				.find(|(_, launcher)| launcher.connection_id == connection_id)
				.map(|(computer_id, _)| computer_id.clone());
			let pending_launch_ids = state
				.pending_launches
				.iter()
				.filter(|(_, pending)| pending.requester_connection_id == connection_id)
				.map(|(request_id, _)| request_id.clone())
				.collect::<Vec<_>>();
			(offline_event, unsubscribe, launcher_computer_id, pending_launch_ids)
		};
		if let Some((desktop_connection, actor, payload)) = unsubscribe {
			self.enqueue(
				&desktop_connection,
				json!({"v":1,"type":"request","from":actor,"payload":payload}),
			);
		}
		if let Some((instance, watchers)) = offline_event {
			for watcher in watchers {
				self.enqueue(&watcher, json!({"v":1,"type":"instance","instance":instance}));
			}
		}
		if let Some(computer_id) = launcher_computer_id {
			self.remove_launcher(&computer_id, "Launcher disconnected");
		}
		for request_id in pending_launch_ids {
			self.finish_launch_request(
				&request_id,
				"rejected",
				None,
				Some("Requester disconnected"),
				None,
			);
		}
	}

	fn remove_instance(&self, instance_id: &str) {
		let (removed, watchers) = {
			let Ok(mut state) = self.state.lock() else {
				return;
			};
			let Some(instance) = state.instances.remove(instance_id) else {
				return;
			};
			state
				.pending_routes
				.retain(|_, route| route.instance_id != instance_id);
			for client in state.connections.values_mut() {
				if client
					.subscription
					.as_ref()
					.is_some_and(|subscription| subscription.instance_id == instance_id)
				{
					client.subscription = None;
				}
			}
			if let Some(client) = state.connections.get_mut(&instance.connection_id) {
				client.registered_instance = None;
			}
			let watchers = state
				.connections
				.iter()
				.filter(|(_, client)| client.watching_instances)
				.map(|(id, _)| id.clone())
				.collect::<Vec<_>>();
			(instance, watchers)
		};
		let event = json!({"v":1,"type":"instance_remove","instanceId":removed.instance_id});
		for watcher in watchers {
			self.enqueue(&watcher, event.clone());
		}
	}

	fn revoke_device(&self, device_id: &str, identity_id: &str, except_connection: Option<&str>) {
		let (targets, instance_connections, instances, launchers, pending_launches) = {
			let Ok(state) = self.state.lock() else {
				return;
			};
			let targets = state
				.connections
				.iter()
				.filter(|(connection_id, client)| {
					client.device.device_id == device_id
						&& Some(connection_id.as_str()) != except_connection
				})
				.map(|(_, client)| client.cancellation.clone())
				.collect::<Vec<_>>();
			let instance_connections = state
				.connections
				.iter()
				.filter(|(_, client)| client.registered_instance.is_some())
				.map(|(id, client)| (id.clone(), client.outbound.clone()))
				.collect::<Vec<_>>();
			let instances = state
				.connections
				.values()
				.filter(|client| client.device.device_id == device_id)
				.filter_map(|client| client.registered_instance.clone())
				.collect::<Vec<_>>();
			let launchers = state
				.launchers
				.iter()
				.filter(|(_, launcher)| {
					state
						.connections
						.get(&launcher.connection_id)
						.is_some_and(|client| client.device.device_id == device_id)
				})
				.map(|(computer_id, _)| computer_id.clone())
				.collect::<Vec<_>>();
			let pending_launches = state
				.pending_launches
				.iter()
				.filter(|(_, pending)| pending.requester_device_id == device_id)
				.map(|(request_id, _)| request_id.clone())
				.collect::<Vec<_>>();
			(targets, instance_connections, instances, launchers, pending_launches)
		};
		let event =
			json!({"v":1,"type":"device_revoked","deviceId":device_id,"identityId":identity_id});
		for (_, outbound) in instance_connections {
			outbound.send(event.clone());
		}
		for instance_id in instances {
			self.remove_instance(&instance_id);
		}
		for computer_id in launchers {
			self.remove_launcher(&computer_id, "Launcher device revoked");
		}
		for request_id in pending_launches {
			self.finish_launch_request(
				&request_id,
				"rejected",
				None,
				Some("Requester device revoked"),
				None,
			);
		}
		for target in targets {
			target.cancel();
		}
	}

	fn register_instance(
		&self,
		connection_id: &str,
		instance_id: &str,
		status: Value,
	) -> Result<Option<String>, &'static str> {
		let mut state = self.state.lock().map_err(|_| "unavailable")?;
		let client = state
			.connections
			.get(connection_id)
			.cloned()
			.ok_or("not_authenticated")?;
		if client.registered_launcher {
			return Err("launcher_connection");
		}
		let Some(computer) = client
			.device
			.computer
			.clone()
			.filter(|computer| computer.enabled)
		else {
			return Err("computer_not_enabled");
		};
		if instance_id.is_empty() || instance_id.len() > 128 {
			return Err("invalid_instance");
		}
		let evicted =
			if state.instances.len() >= MAX_INSTANCES && !state.instances.contains_key(instance_id) {
				let oldest = state
					.instances
					.iter()
					.filter(|(_, instance)| !instance.online)
					.min_by_key(|(_, instance)| instance.last_seen_ms)
					.map(|(id, _)| id.clone())
					.ok_or("too_many_instances")?;
				state.instances.remove(&oldest);
				Some(oldest)
			} else {
				None
			};
		if state
			.instances
			.get(instance_id)
			.is_some_and(|existing| existing.online && existing.connection_id != connection_id)
		{
			return Err("duplicate_instance");
		}
		if let Some(previous) = client
			.registered_instance
			.as_deref()
			.filter(|previous| *previous != instance_id)
		{
			state.instances.remove(previous);
		}
		state
			.instances
			.insert(instance_id.to_owned(), InstanceRecord {
				instance_id: instance_id.to_owned(),
				connection_id: connection_id.to_owned(),
				computer,
				owner_id: client.device.identity_id,
				owner_name: client.device.name,
				status,
				online: true,
				last_seen_ms: now_ms(),
			});
		if let Some(client) = state.connections.get_mut(connection_id) {
			client.registered_instance = Some(instance_id.to_owned());
		}
		Ok(evicted)
	}

	fn update_status(&self, connection_id: &str, status: Value) -> Result<String, &'static str> {
		let mut state = self.state.lock().map_err(|_| "unavailable")?;
		let instance_id = state
			.connections
			.get(connection_id)
			.and_then(|client| client.registered_instance.clone())
			.ok_or("instance_not_registered")?;
		let instance = state
			.instances
			.get_mut(&instance_id)
			.ok_or("instance_not_registered")?;
		instance.status = status;
		instance.last_seen_ms = now_ms();
		Ok(instance_id)
	}

	fn finish_registered_launches(&self) {
		let ready = self.state.lock().map_or_else(
			|_| Vec::new(),
			|state| {
				state
					.pending_launches
					.iter()
					.filter_map(|(request_id, pending)| {
						if pending.expires_at <= now_ms() {
							return None;
						}
						let result = pending.start_result.as_ref()?;
						let instance_id = result.get("instanceId").and_then(Value::as_str)?;
						let session_id = result.get("sessionId").and_then(Value::as_str)?;
						let instance = state.instances.get(instance_id)?;
						(instance.online
							&& instance.computer.computer_id == pending.computer_id
							&& instance.owner_id == pending.owner_id
							&& !pending.existing_instance_ids.contains(instance_id)
							&& instance.status.get("sessionId").and_then(Value::as_str)
								== Some(session_id))
						.then(|| (request_id.clone(), session_id.to_owned(), instance_id.to_owned()))
					})
					.collect::<Vec<_>>()
			},
		);
		for (request_id, session_id, instance_id) in ready {
			self.finish_launch_request(
				&request_id,
				"started",
				Some(&session_id),
				None,
				Some(&instance_id),
			);
		}
	}

	fn instance_snapshot(&self, connection_id: &str) -> Result<Vec<Value>, &'static str> {
		let mut state = self.state.lock().map_err(|_| "unavailable")?;
		let client = state
			.connections
			.get_mut(connection_id)
			.ok_or("not_authenticated")?;
		if !can_view_instances(client.device.kind) {
			return Err("phone_required");
		}
		client.watching_instances = true;
		Ok(state.instances.values().map(instance_value).collect())
	}

	fn launcher_snapshot(&self, connection_id: &str) -> Result<Vec<Value>, &'static str> {
		let mut state = self.state.lock().map_err(|_| "unavailable")?;
		let client = state
			.connections
			.get_mut(connection_id)
			.ok_or("not_authenticated")?;
		if client.device.kind != DeviceKind::Phone {
			return Err("phone_required");
		}
		client.watching_launchers = true;
		Ok(state.launchers.values().map(launcher_value).collect())
	}

	fn register_launcher(
		&self,
		connection_id: &str,
		directory_mode: String,
		projects: Vec<LaunchProject>,
	) -> Result<(), &'static str> {
		let mut state = self.state.lock().map_err(|_| "unavailable")?;
		let client = state
			.connections
			.get(connection_id)
			.cloned()
			.ok_or("not_authenticated")?;
		if client.device.kind != DeviceKind::Desktop {
			return Err("desktop_required");
		}
		if client.registered_instance.is_some() {
			return Err("session_connection");
		}
		let Some(computer) = client
			.device
			.computer
			.clone()
			.filter(|computer| computer.enabled)
		else {
			return Err("computer_not_enabled");
		};
		let computer_id = computer.computer_id.clone();
		let replacing = state
			.launchers
			.get(&computer_id)
			.is_some_and(|existing| existing.connection_id == connection_id);
		if let Some(existing) = state.launchers.get(&computer_id) {
			if existing.connection_id != connection_id {
				return Err("duplicate_launcher");
			}
		} else if state.launchers.len() >= MAX_LAUNCHERS {
			return Err("too_many_launchers");
		}
		state.launchers.insert(computer_id.clone(), LauncherRecord {
			connection_id: connection_id.to_owned(),
			computer,
			owner_id: client.device.identity_id,
			owner_name: client.device.name,
			directory_mode,
			projects,
		});
		state
			.pending_directories
			.retain(|_, pending| pending.launcher_connection_id != connection_id);
		state
			.directory_selections
			.retain(|_, selection| selection.launcher_connection_id != connection_id);
		if let Some(client) = state.connections.get_mut(connection_id) {
			client.registered_launcher = true;
		}
		drop(state);
		if replacing {
			let request_ids = self.state.lock().map_or_else(
				|_| Vec::new(),
				|state| {
					state
						.pending_launches
						.iter()
						.filter(|(_, pending)| pending.computer_id == computer_id)
						.map(|(request_id, _)| request_id.clone())
						.collect::<Vec<_>>()
				},
			);
			for request_id in request_ids {
				self.finish_launch_request(
					&request_id,
					"rejected",
					None,
					Some("Launcher options changed"),
					None,
				);
			}
		}
		Ok(())
	}

	fn broadcast_launcher_presence(&self, computer_id: &str, state: &str) {
		let (event, watchers) = {
			let Ok(state_guard) = self.state.lock() else {
				return;
			};
			let event = if let Some(launcher) = state_guard.launchers.get(computer_id) {
				json!({
					"v":1,
					"type":"launcher_presence",
					"state":state,
					"computerId":computer_id,
					"launcher":launcher_value(launcher)
				})
			} else {
				json!({
					"v":1,
					"type":"launcher_presence",
					"state":"offline",
					"computerId":computer_id
				})
			};
			let watchers = state_guard
				.connections
				.iter()
				.filter(|(_, client)| {
					client.device.kind == DeviceKind::Phone && client.watching_launchers
				})
				.map(|(connection_id, _)| connection_id.clone())
				.collect::<Vec<_>>();
			(event, watchers)
		};
		for watcher in watchers {
			self.enqueue(&watcher, event.clone());
		}
	}

	fn remove_launcher(&self, computer_id: &str, result_message: &str) {
		let (connection_id, directory_requests) = {
			let Ok(mut state) = self.state.lock() else {
				return;
			};
			let Some(launcher) = state.launchers.remove(computer_id) else {
				return;
			};
			let directory_requests = state
				.pending_directories
				.iter()
				.filter(|(_, pending)| pending.launcher_connection_id == launcher.connection_id)
				.map(|(_, pending)| pending.clone())
				.collect::<Vec<_>>();
			state
				.pending_directories
				.retain(|_, pending| pending.launcher_connection_id != launcher.connection_id);
			state
				.directory_selections
				.retain(|_, selection| selection.launcher_connection_id != launcher.connection_id);
			if let Some(client) = state.connections.get_mut(&launcher.connection_id) {
				client.registered_launcher = false;
			}
			(Some(launcher.connection_id), directory_requests)
		};
		self.broadcast_launcher_presence(computer_id, "offline");
		for pending in directory_requests {
			self.enqueue(
				&pending.requester_connection_id,
				json!({
					"v":1,
					"type":"launch_directory_result",
					"requestId":pending.request_id,
					"computerId":pending.computer_id,
					"action":pending.action,
					"state":"rejected",
					"message":result_message
				}),
			);
		}
		if let Some(connection_id) = connection_id {
			let request_ids = self.state.lock().map_or_else(
				|_| Vec::new(),
				|state| {
					state
						.pending_launches
						.iter()
						.filter(|(_, pending)| pending.launcher_connection_id == connection_id)
						.map(|(request_id, _)| request_id.clone())
						.collect::<Vec<_>>()
				},
			);
			for request_id in request_ids {
				self.finish_launch_request(&request_id, "rejected", None, Some(result_message), None);
			}
		}
	}

	fn expire_launch_requests(&self, now: i64) {
		let (expired, expired_directories) = self.state.lock().map_or_else(
			|_| (Vec::new(), Vec::new()),
			|mut state| {
				state
					.launch_history
					.retain(|_, terminal| terminal.expires_at > now);
				let expired_directories = state
					.pending_directories
					.iter()
					.filter(|(_, pending)| pending.expires_at <= now)
					.map(|(request_id, pending)| (request_id.clone(), pending.clone()))
					.collect::<Vec<_>>();
				for (request_id, _) in &expired_directories {
					state.pending_directories.remove(request_id);
				}
				state
					.directory_selections
					.retain(|_, selection| selection.expires_at > now);
				let expired = state
					.pending_launches
					.iter()
					.filter(|(_, pending)| pending.expires_at <= now)
					.map(|(request_id, _)| request_id.clone())
					.collect::<Vec<_>>();
				(expired, expired_directories)
			},
		);
		for (request_id, pending) in expired_directories {
			self.enqueue(
				&pending.requester_connection_id,
				json!({
					"v":1,
					"type":"launch_directory_result",
					"requestId":request_id,
					"computerId":pending.computer_id,
					"action":pending.action,
					"state":"expired",
					"message":"The directory request expired"
				}),
			);
		}
		for request_id in expired {
			self.finish_launch_request(
				&request_id,
				"expired",
				None,
				Some("Launcher request expired"),
				None,
			);
		}
	}

	fn finish_launch_request(
		&self,
		request_id: &str,
		result_state: &str,
		session_id: Option<&str>,
		message: Option<&str>,
		instance_id: Option<&str>,
	) -> bool {
		let (pending, requester_result, owner_result, owner_connections) = {
			let Ok(mut state) = self.state.lock() else {
				return false;
			};
			let Some(pending) = state.pending_launches.remove(request_id) else {
				return false;
			};
			let mut result = json!({
				"v":1,
				"type":"launch_result",
				"requestId":request_id,
				"state":result_state
			});
			if let Some(project_id) = &pending.project_id {
				result["projectId"] = Value::String(project_id.clone());
			}
			if let Some(directory_id) = &pending.directory_id {
				result["directoryId"] = Value::String(directory_id.clone());
			}
			if let Some(model) = &pending.model {
				result["model"] = Value::String(model.clone());
			}
			if let Some(effort) = &pending.effort {
				result["effort"] = Value::String(effort.clone());
			}
			if let Some(session_id) = session_id {
				result["sessionId"] = Value::String(session_id.to_owned());
			}
			if let Some(instance_id) = instance_id {
				result["instanceId"] = Value::String(instance_id.to_owned());
			}
			if let Some(message) = message {
				result["message"] = Value::String(message.to_owned());
			}
			let mut owner_result = result.clone();
			owner_result["requester"] = json!({
				"identityId":pending.requester_identity_id,
				"deviceId":pending.requester_device_id,
				"name":pending.requester_name
			});
			let owner_connections = state
				.connections
				.iter()
				.filter(|(connection_id, client)| {
					client.device.kind == DeviceKind::Phone
						&& client.device.identity_id == pending.owner_id
						&& connection_id.as_str() != pending.requester_connection_id
				})
				.map(|(connection_id, _)| connection_id.clone())
				.collect::<Vec<_>>();
			let terminal = LaunchTerminal {
				computer_id:         pending.computer_id.clone(),
				requester_device_id: pending.requester_device_id.clone(),
				owner_id:            pending.owner_id.clone(),
				requester_result:    result.clone(),
				owner_result:        owner_result.clone(),
				expires_at:          now_ms() + LAUNCH_RESULT_TTL_MS,
			};
			state
				.launch_history
				.retain(|_, terminal| terminal.expires_at > now_ms());
			state.launch_history.insert(request_id.to_owned(), terminal);
			(pending, result, owner_result, owner_connections)
		};
		self.enqueue(&pending.requester_connection_id, requester_result);
		for owner_connection in owner_connections {
			self.enqueue(&owner_connection, owner_result.clone());
		}
		true
	}

	fn route_launch_request(&self, connection_id: &str, frame: &Value) -> Result<(), &'static str> {
		self.expire_launch_requests(now_ms());
		let request_id = frame
			.get("id")
			.and_then(Value::as_str)
			.filter(|id| valid_identifier(id))
			.ok_or("invalid_payload")?;
		let computer_id = frame
			.get("computerId")
			.and_then(Value::as_str)
			.ok_or("invalid_payload")?;
		let project_id = frame.get("projectId").and_then(Value::as_str);
		let directory_id = frame.get("directoryId").and_then(Value::as_str);
		if project_id.is_some() == directory_id.is_some() {
			return Err("invalid_payload");
		}
		let model = frame.get("model").and_then(Value::as_str);
		let effort = frame.get("effort").and_then(Value::as_str);
		let (launcher, client, pending, duplicate_terminal) = {
			let mut state = self.state.lock().map_err(|_| "unavailable")?;
			let client = state
				.connections
				.get(connection_id)
				.cloned()
				.ok_or("not_authenticated")?;
			if client.device.kind != DeviceKind::Phone {
				return Err("phone_required");
			}
			if let Some(terminal) = state.launch_history.get(request_id) {
				if terminal.computer_id != computer_id
					|| terminal.requester_device_id != client.device.device_id
				{
					return Err("duplicate_request");
				}
				(None, client, None, Some(terminal.requester_result.clone()))
			} else if let Some(existing) = state.pending_launches.get_mut(request_id) {
				if existing.computer_id != computer_id
					|| existing.requester_device_id != client.device.device_id
				{
					return Err("duplicate_request");
				}
				connection_id.clone_into(&mut existing.requester_connection_id);
				(None, client, Some(existing.clone()), None)
			} else {
				let launcher = state
					.launchers
					.get(computer_id)
					.cloned()
					.ok_or("launcher_offline")?;
				if !launcher.computer.enabled {
					return Err("computer_not_enabled");
				}
				let consumes_directory_selection = if let Some(project_id) = project_id {
					let project = launcher
						.projects
						.iter()
						.find(|project| project.project_id == project_id);
					if project.is_none_or(|project| {
						model.is_some_and(|model| !project.models.iter().any(|option| option == model))
							|| effort.is_some_and(|effort| {
								model.is_none_or(|model| {
									!project
										.efforts_by_model
										.get(model)
										.is_some_and(|options| options.iter().any(|option| option == effort))
								})
							})
					}) {
						return Err("stale_options");
					}
					false
				} else {
					if client.device.identity_id != launcher.owner_id
						|| launcher.directory_mode != "owner"
					{
						return Err("not_owner");
					}
					state
						.directory_selections
						.retain(|_, selection| selection.expires_at > now_ms());
					let selection = directory_id
						.and_then(|directory_id| state.directory_selections.get(directory_id))
						.filter(|selection| {
							selection.computer_id == computer_id
								&& selection.launcher_connection_id == launcher.connection_id
								&& selection.owner_id == launcher.owner_id
								&& selection.expires_at > now_ms()
						})
						.ok_or("stale_options")?;
					if model.is_some_and(|model| !selection.models.iter().any(|option| option == model))
						|| effort.is_some_and(|effort| {
							model.is_none_or(|model| {
								!selection
									.efforts_by_model
									.get(model)
									.is_some_and(|options| options.iter().any(|option| option == effort))
							})
						}) {
						return Err("stale_options");
					}
					true
				};
				if state.pending_launches.len() >= MAX_PENDING_LAUNCHES {
					return Err("server_busy");
				}
				if state.launch_history.len() + state.pending_launches.len() >= MAX_LAUNCH_HISTORY {
					return Err("server_busy");
				}
				let pending = PendingLaunch {
					request_id:              request_id.to_owned(),
					computer_id:             computer_id.to_owned(),
					requester_connection_id: connection_id.to_owned(),
					launcher_connection_id:  launcher.connection_id.clone(),
					existing_instance_ids:   state
						.instances
						.values()
						.filter(|instance| instance.computer.computer_id == computer_id)
						.map(|instance| instance.instance_id.clone())
						.collect(),
					existing_session_ids:    state
						.instances
						.values()
						.filter(|instance| instance.computer.computer_id == computer_id)
						.filter_map(|instance| {
							instance
								.status
								.get("sessionId")
								.and_then(Value::as_str)
								.map(ToOwned::to_owned)
						})
						.collect(),
					requester_identity_id:   client.device.identity_id.clone(),
					requester_device_id:     client.device.device_id.clone(),
					requester_name:          client.device.name.clone(),
					owner_id:                launcher.owner_id.clone(),
					project_id:              project_id.map(ToOwned::to_owned),
					directory_id:            directory_id.map(ToOwned::to_owned),
					model:                   model.map(ToOwned::to_owned),
					effort:                  effort.map(ToOwned::to_owned),
					expires_at:              now_ms() + LAUNCH_REQUEST_TTL_MS,
					start_result:            None,
					notified_owner:          false,
					decision:                None,
				};
				state
					.pending_launches
					.insert(request_id.to_owned(), pending.clone());
				if consumes_directory_selection && let Some(directory_id) = directory_id {
					state.directory_selections.remove(directory_id);
				}
				(Some(launcher), client, Some(pending), None)
			}
		};
		if let Some(result) = duplicate_terminal {
			self.enqueue(connection_id, result);
			return Ok(());
		}
		let pending = pending.ok_or("request_not_found")?;
		let expires_at = pending.expires_at;
		let launch_pending = launch_pending_value(&pending, false);
		if let Some(launcher) = launcher {
			let mut payload = frame.clone();
			payload["expiresAt"] = Value::from(expires_at);
			let forwarded = json!({
				"v":1,
				"type":"launch_request",
				"from":actor_value(&client, connection_id),
				"payload":payload
			});
			if !self.enqueue(&launcher.connection_id, forwarded) {
				self.finish_launch_request(
					request_id,
					"rejected",
					None,
					Some("Launcher is unavailable"),
					None,
				);
				return Ok(());
			}
		}
		if !self.enqueue(connection_id, launch_pending) {
			self.finish_launch_request(
				request_id,
				"rejected",
				None,
				Some("Requester is unavailable"),
				None,
			);
		}
		Ok(())
	}

	fn route_launch_directory_request(
		&self,
		connection_id: &str,
		frame: &Value,
	) -> Result<(), &'static str> {
		self.expire_launch_requests(now_ms());
		let request_id = frame
			.get("id")
			.and_then(Value::as_str)
			.filter(|id| valid_identifier(id))
			.ok_or("invalid_payload")?;
		let computer_id = frame
			.get("computerId")
			.and_then(Value::as_str)
			.filter(|id| valid_identifier(id))
			.ok_or("invalid_payload")?;
		let action = frame
			.get("action")
			.and_then(Value::as_str)
			.ok_or("invalid_payload")?;
		let (launcher_connection_id, client, expires_at, mut payload) = {
			let mut state = self.state.lock().map_err(|_| "unavailable")?;
			let client = state
				.connections
				.get(connection_id)
				.cloned()
				.ok_or("not_authenticated")?;
			if client.device.kind != DeviceKind::Phone {
				return Err("phone_required");
			}
			let launcher = state
				.launchers
				.get(computer_id)
				.cloned()
				.ok_or("launcher_offline")?;
			if !launcher.computer.enabled {
				return Err("computer_not_enabled");
			}
			if launcher.directory_mode != "owner" || launcher.owner_id != client.device.identity_id {
				return Err("not_owner");
			}
			state
				.pending_directories
				.retain(|_, pending| pending.expires_at > now_ms());
			state
				.directory_selections
				.retain(|_, selection| selection.expires_at > now_ms());
			if state.pending_directories.contains_key(request_id) {
				return Err("duplicate_request");
			}
			if state.pending_directories.len() >= MAX_PENDING_LAUNCHES {
				return Err("server_busy");
			}
			let expires_at = now_ms() + LAUNCH_DIRECTORY_REQUEST_TTL_MS;
			let pending = PendingDirectoryRequest {
				request_id: request_id.to_owned(),
				computer_id: computer_id.to_owned(),
				launcher_connection_id: launcher.connection_id.clone(),
				requester_connection_id: connection_id.to_owned(),
				requester_device_id: client.device.device_id.clone(),
				requester_identity_id: client.device.identity_id.clone(),
				action: action.to_owned(),
				expires_at,
			};
			state
				.pending_directories
				.insert(request_id.to_owned(), pending);
			(launcher.connection_id, client, expires_at, frame.clone())
		};
		payload["expiresAt"] = Value::from(expires_at);
		if !self.enqueue(
			&launcher_connection_id,
			json!({
				"v":1,
				"type":"launch_directory_request",
				"from":actor_value(&client, connection_id),
				"payload":payload
			}),
		) {
			if let Ok(mut state) = self.state.lock() {
				state.pending_directories.remove(request_id);
			}
			return Err("launcher_offline");
		}
		Ok(())
	}

	fn accept_launch_directory_result(
		&self,
		connection_id: &str,
		frame: &Value,
	) -> Result<(), &'static str> {
		self.expire_launch_requests(now_ms());
		let request_id = frame
			.get("requestId")
			.and_then(Value::as_str)
			.filter(|id| valid_identifier(id))
			.ok_or("invalid_payload")?;
		let result = {
			let mut state = self.state.lock().map_err(|_| "unavailable")?;
			let client = state
				.connections
				.get(connection_id)
				.filter(|client| client.registered_launcher)
				.cloned()
				.ok_or("launcher_required")?;
			let pending = state
				.pending_directories
				.get(request_id)
				.cloned()
				.ok_or("request_not_found")?;
			if pending.expires_at <= now_ms() {
				state.pending_directories.remove(request_id);
				return Err("request_expired");
			}
			if pending.launcher_connection_id != connection_id
				|| client
					.device
					.computer
					.as_ref()
					.map(|computer| &computer.computer_id)
					!= Some(&pending.computer_id)
				|| client.device.identity_id != pending.requester_identity_id
				|| frame.get("computerId").and_then(Value::as_str) != Some(&pending.computer_id)
				|| frame.get("action").and_then(Value::as_str) != Some(&pending.action)
			{
				return Err("request_not_found");
			}
			let requester = state
				.connections
				.get(&pending.requester_connection_id)
				.filter(|requester| {
					requester.device.kind == DeviceKind::Phone
						&& requester.device.device_id == pending.requester_device_id
						&& requester.device.identity_id == pending.requester_identity_id
				})
				.map(|_| pending.requester_connection_id.clone());
			let Some(requester_connection_id) = requester else {
				state.pending_directories.remove(request_id);
				return Err("request_not_found");
			};
			if frame.get("state").and_then(Value::as_str) == Some("ok") && pending.action == "select" {
				let directory_id = frame
					.get("directoryId")
					.and_then(Value::as_str)
					.filter(|id| valid_identifier(id))
					.ok_or("invalid_payload")?;
				let models =
					launch_option_list(frame.get("models").ok_or("invalid_payload")?, MAX_LAUNCH_MODELS)
						.ok_or("invalid_payload")?;
				let efforts_object = frame
					.get("effortsByModel")
					.and_then(Value::as_object)
					.ok_or("invalid_payload")?;
				if efforts_object.len() > models.len() {
					return Err("invalid_payload");
				}
				let mut efforts_by_model = HashMap::new();
				for (model, efforts) in efforts_object {
					if !models.iter().any(|known| known == model) {
						return Err("invalid_payload");
					}
					efforts_by_model.insert(
						model.clone(),
						launch_option_list(efforts, MAX_LAUNCH_EFFORTS).ok_or("invalid_payload")?,
					);
				}
				state
					.directory_selections
					.insert(directory_id.to_owned(), DirectorySelection {
						computer_id: pending.computer_id.clone(),
						launcher_connection_id: connection_id.to_owned(),
						owner_id: pending.requester_identity_id,
						models,
						efforts_by_model,
						expires_at: now_ms() + LAUNCH_DIRECTORY_SELECTION_TTL_MS,
					});
			}
			state.pending_directories.remove(request_id);
			(requester_connection_id, frame.clone())
		};
		self.enqueue(&result.0, result.1);
		Ok(())
	}

	fn route_launch_decision(&self, connection_id: &str, frame: &Value) -> Result<(), &'static str> {
		self.expire_launch_requests(now_ms());
		let request_id = frame
			.get("requestId")
			.and_then(Value::as_str)
			.filter(|id| valid_identifier(id))
			.ok_or("invalid_payload")?;
		let decision = frame
			.get("decision")
			.and_then(Value::as_str)
			.filter(|decision| matches!(*decision, "allow" | "deny"))
			.ok_or("invalid_payload")?;
		let (launcher_connection, actor, payload) = {
			let mut state = self.state.lock().map_err(|_| "unavailable")?;
			let client = state
				.connections
				.get(connection_id)
				.cloned()
				.ok_or("not_authenticated")?;
			if client.device.kind != DeviceKind::Phone {
				return Err("phone_required");
			}
			let pending = state
				.pending_launches
				.get_mut(request_id)
				.ok_or("request_not_found")?;
			if pending.expires_at <= now_ms() {
				return Err("request_expired");
			}
			if client.device.identity_id != pending.owner_id {
				return Err("not_owner");
			}
			if pending.requester_identity_id == pending.owner_id {
				return Err("decision_not_required");
			}
			if !pending.notified_owner {
				return Err("request_not_pending");
			}
			if pending.decision.is_some() {
				return Err("decision_consumed");
			}
			pending.decision = Some(decision.to_owned());
			let launcher_connection = pending.launcher_connection_id.clone();
			(launcher_connection, actor_value(&client, connection_id), frame.clone())
		};
		if !self.enqueue(
			&launcher_connection,
			json!({
				"v":1,
				"type":"launch_decide",
				"from":actor,
				"payload":payload
			}),
		) {
			self.finish_launch_request(
				request_id,
				"rejected",
				None,
				Some("Launcher is unavailable"),
				None,
			);
		}
		Ok(())
	}

	fn check_launch_request(&self, connection_id: &str, frame: &Value) -> Result<(), &'static str> {
		self.expire_launch_requests(now_ms());
		let query_id = frame
			.get("id")
			.and_then(Value::as_str)
			.filter(|id| valid_identifier(id))
			.ok_or("invalid_payload")?;
		let request_id = frame
			.get("requestId")
			.and_then(Value::as_str)
			.filter(|id| valid_identifier(id))
			.ok_or("invalid_payload")?;
		let response = {
			let state = self.state.lock().map_err(|_| "unavailable")?;
			let client = state
				.connections
				.get(connection_id)
				.ok_or("not_authenticated")?;
			if client.device.kind != DeviceKind::Phone {
				return Err("phone_required");
			}
			if let Some(pending) = state.pending_launches.get(request_id) {
				if client.device.identity_id != pending.owner_id || !pending.notified_owner {
					return Err("not_owner");
				}
				if pending.expires_at <= now_ms() {
					return Err("request_expired");
				}
				let mut value = launch_pending_value(pending, true);
				value["id"] = Value::String(query_id.to_owned());
				value
			} else if let Some(terminal) = state.launch_history.get(request_id) {
				if client.device.identity_id != terminal.owner_id {
					return Err("not_owner");
				}
				let mut value = terminal.owner_result.clone();
				value["id"] = Value::String(query_id.to_owned());
				value
			} else {
				return Err("request_not_found");
			}
		};
		self.enqueue(connection_id, response);
		Ok(())
	}

	fn notify_launch_owner(&self, connection_id: &str, frame: &Value) -> Result<(), &'static str> {
		let request_id = frame
			.get("requestId")
			.and_then(Value::as_str)
			.filter(|id| valid_identifier(id))
			.ok_or("invalid_payload")?;
		let project_id = frame
			.get("projectId")
			.and_then(Value::as_str)
			.ok_or("invalid_payload")?;
		let model = frame.get("model").and_then(Value::as_str);
		let effort = frame.get("effort").and_then(Value::as_str);
		let expires_at = frame
			.get("expiresAt")
			.and_then(Value::as_i64)
			.ok_or("invalid_payload")?;
		let (pending, owner_connections) = {
			let mut state = self.state.lock().map_err(|_| "unavailable")?;
			let launcher = state
				.connections
				.get(connection_id)
				.filter(|client| client.registered_launcher)
				.ok_or("launcher_required")?;
			let computer_id = launcher
				.device
				.computer
				.as_ref()
				.filter(|computer| computer.enabled)
				.map(|computer| computer.computer_id.clone())
				.ok_or("computer_not_enabled")?;
			let pending = state
				.pending_launches
				.get_mut(request_id)
				.ok_or("request_not_found")?;
			if pending.computer_id != computer_id
				|| pending.launcher_connection_id != connection_id
				|| pending.requester_identity_id == pending.owner_id
				|| pending.project_id.as_deref() != Some(project_id)
				|| pending.model.as_deref() != model
				|| pending.effort.as_deref() != effort
				|| pending.expires_at != expires_at
				|| pending.expires_at <= now_ms()
				|| pending.decision.is_some()
			{
				return Err("request_not_pending");
			}
			pending.notified_owner = true;
			let pending = pending.clone();
			let owner_connections = state
				.connections
				.iter()
				.filter(|(_, client)| {
					client.device.kind == DeviceKind::Phone
						&& client.device.identity_id == pending.owner_id
				})
				.map(|(id, _)| id.clone())
				.collect::<Vec<_>>();
			(pending, owner_connections)
		};
		let notification = launch_pending_value(&pending, true);
		let mut delivered = false;
		for owner_connection in owner_connections {
			delivered |= self.enqueue(&owner_connection, notification.clone());
		}
		if !delivered {
			self.finish_launch_request(
				request_id,
				"rejected",
				None,
				Some("Owner is unavailable"),
				None,
			);
			return Err("owner_offline");
		}
		Ok(())
	}

	fn accept_launch_result(&self, connection_id: &str, frame: &Value) -> Result<(), &'static str> {
		let request_id = frame
			.get("requestId")
			.and_then(Value::as_str)
			.filter(|id| valid_identifier(id))
			.ok_or("invalid_payload")?;
		let result_state = frame
			.get("state")
			.and_then(Value::as_str)
			.filter(|state| {
				matches!(*state, "started" | "denied" | "expired" | "cancelled" | "rejected")
			})
			.ok_or("invalid_payload")?;
		let project_id = frame.get("projectId").and_then(Value::as_str);
		let directory_id = frame.get("directoryId").and_then(Value::as_str);
		if project_id.is_some() == directory_id.is_some() {
			return Err("invalid_payload");
		}
		let model = frame.get("model").and_then(Value::as_str);
		let effort = frame.get("effort").and_then(Value::as_str);
		let session_id = frame.get("sessionId").and_then(Value::as_str);
		let instance_id = frame.get("instanceId").and_then(Value::as_str);
		let message = frame.get("message").and_then(Value::as_str);
		let mut reject_started = false;
		let mut started_registered = false;
		{
			let mut state = self.state.lock().map_err(|_| "unavailable")?;
			let client = state
				.connections
				.get(connection_id)
				.filter(|client| client.registered_launcher)
				.cloned()
				.ok_or("launcher_required")?;
			let pending = state
				.pending_launches
				.get(request_id)
				.cloned()
				.ok_or("request_not_found")?;
			if pending.launcher_connection_id != connection_id
				|| client
					.device
					.computer
					.as_ref()
					.map(|computer| &computer.computer_id)
					!= Some(&pending.computer_id)
				|| pending.project_id.as_deref() != project_id
				|| pending.directory_id.as_deref() != directory_id
				|| pending.model.as_deref() != model
				|| pending.effort.as_deref() != effort
			{
				return Err("request_not_found");
			}
			if pending.expires_at <= now_ms() {
				return Err("request_expired");
			}
			if result_state == "started"
				&& (session_id.is_none_or(|session_id| !valid_identifier(session_id))
					|| instance_id.is_none_or(|instance_id| !valid_identifier(instance_id)))
			{
				return Err("invalid_payload");
			}
			if result_state != "started" && (session_id.is_some() || instance_id.is_some()) {
				return Err("invalid_payload");
			}
			if message.is_some_and(|message| !valid_text(message, 1024)) {
				return Err("invalid_payload");
			}
			if result_state == "started"
				&& pending.requester_identity_id != pending.owner_id
				&& pending.decision.as_deref() != Some("allow")
			{
				return Err("approval_required");
			}
			if result_state == "denied"
				&& pending.requester_identity_id != pending.owner_id
				&& pending.decision.as_deref() == Some("allow")
			{
				return Err("decision_consumed");
			}
			if result_state == "started" {
				let instance_id = instance_id.ok_or("invalid_payload")?;
				let session_id = session_id.ok_or("invalid_payload")?;
				let already_claimed = state.pending_launches.iter().any(|(other_id, other)| {
					other_id != request_id
						&& other.computer_id == pending.computer_id
						&& other
							.start_result
							.as_ref()
							.and_then(|result| result.get("instanceId"))
							.and_then(Value::as_str)
							== Some(instance_id)
				}) || state.launch_history.values().any(|terminal| {
					terminal.computer_id == pending.computer_id
						&& terminal.owner_result.get("state").and_then(Value::as_str) == Some("started")
						&& terminal
							.owner_result
							.get("instanceId")
							.and_then(Value::as_str)
							== Some(instance_id)
				});
				if pending.existing_instance_ids.contains(instance_id)
					|| pending.existing_session_ids.contains(session_id)
					|| already_claimed
				{
					reject_started = true;
				} else if let Some(instance) = state.instances.get(instance_id) {
					if instance.computer.computer_id != pending.computer_id
						|| instance.owner_id != pending.owner_id
					{
						reject_started = true;
					} else if instance.online
						&& instance.status.get("sessionId").and_then(Value::as_str) == Some(session_id)
					{
						started_registered = true;
					} else {
						let tracked = state
							.pending_launches
							.get_mut(request_id)
							.ok_or("request_not_found")?;
						if tracked
							.start_result
							.as_ref()
							.is_some_and(|result| result != frame)
						{
							return Err("result_consumed");
						}
						tracked.start_result = Some(frame.clone());
						return Ok(());
					}
				} else {
					let tracked = state
						.pending_launches
						.get_mut(request_id)
						.ok_or("request_not_found")?;
					if tracked
						.start_result
						.as_ref()
						.is_some_and(|result| result != frame)
					{
						return Err("result_consumed");
					}
					tracked.start_result = Some(frame.clone());
					return Ok(());
				}
			}
		}
		if reject_started {
			self.finish_launch_request(
				request_id,
				"rejected",
				None,
				Some("The reported instance was not a new session on this computer."),
				None,
			);
		} else if result_state == "started" && started_registered {
			self.finish_launch_request(request_id, "started", session_id, message, instance_id);
		} else if result_state != "started" {
			self.finish_launch_request(request_id, result_state, session_id, message, instance_id);
		}
		Ok(())
	}

	fn route_request(
		&self,
		connection_id: &str,
		instance_id: &str,
		payload: Value,
	) -> Result<(String, Value), &'static str> {
		let payload_type = payload
			.get("type")
			.and_then(Value::as_str)
			.ok_or("invalid_payload")?;
		let mut state = self.state.lock().map_err(|_| "unavailable")?;
		let client = state
			.connections
			.get(connection_id)
			.cloned()
			.ok_or("not_authenticated")?;
		if !can_view_instances(client.device.kind) {
			return Err("phone_required");
		}
		if matches!(payload_type, "report" | "quota_reset")
			&& payload.get("instanceId").and_then(Value::as_str) != Some(instance_id)
		{
			return Err("invalid_payload");
		}
		let instance = state
			.instances
			.get(instance_id)
			.cloned()
			.ok_or("instance_offline")?;
		if !instance.online {
			return Err("instance_offline");
		}
		if payload_type == "action"
			&& payload
				.get("action")
				.and_then(Value::as_object)
				.and_then(|action| action.get("kind"))
				.and_then(Value::as_str)
				== Some("global_fast")
			&& client.device.identity_id != instance.owner_id
		{
			return Err("owner_required");
		}
		if matches!(payload_type, "file_download" | "resume_sessions" | "resume_session")
			&& client.device.identity_id != instance.owner_id
		{
			return Err("owner_required");
		}
		let report = if payload_type == "report" {
			let computer_id = payload
				.get("computerId")
				.and_then(Value::as_str)
				.ok_or("invalid_payload")?;
			if !instance.computer.enabled || instance.computer.computer_id != computer_id {
				return Err("wrong_computer");
			}
			Some(
				payload
					.get("report")
					.and_then(Value::as_str)
					.ok_or("invalid_payload")?
					.to_owned(),
			)
		} else {
			None
		};
		if payload_type == "quota_reset" {
			if !validate_quota_reset_request(&payload) {
				return Err("invalid_payload");
			}
			if client.device.identity_id != instance.owner_id {
				return Err("owner_required");
			}
			if !instance.computer.enabled
				|| instance.computer.computer_id
					!= payload
						.get("computerId")
						.and_then(Value::as_str)
						.unwrap_or_default()
			{
				return Err("wrong_computer");
			}
		}
		let pending_key = if payload_type == "unsubscribe" {
			None
		} else {
			let key = (connection_id.to_owned(), message_id_key(&payload).ok_or("invalid_payload")?);
			if state.pending_routes.contains_key(&key) {
				return Err("duplicate_request");
			}
			if state.pending_routes.len() >= MAX_PENDING_ROUTES {
				return Err("server_busy");
			}
			Some(key)
		};
		if payload_type == "unsubscribe" {
			if let Some(registered) = state.connections.get_mut(connection_id)
				&& registered
					.subscription
					.as_ref()
					.is_some_and(|subscription| subscription.instance_id == instance_id)
			{
				registered.subscription = None;
			}
			state.pending_routes.retain(|(requester, _), route| {
				requester != connection_id
					|| route.instance_id != instance_id
					|| matches!(route.kind, RouteKind::Report | RouteKind::QuotaReset)
			});
			return Ok((instance.connection_id, actor_value(&client, connection_id)));
		}
		if matches!(payload_type, "report" | "quota_reset") {
			// Reports and quota resets do not attach to or subscribe to session
			// state.
		} else if payload_type == "subscribe" {
			let session_id = payload
				.get("sessionId")
				.and_then(Value::as_str)
				.ok_or("invalid_payload")?;
			if session_id.is_empty() || session_id.len() > 256 {
				return Err("invalid_payload");
			}
			state
				.connections
				.get_mut(connection_id)
				.ok_or("not_authenticated")?
				.subscription = Some(Subscription {
				instance_id: instance_id.to_owned(),
				session_id:  session_id.to_owned(),
			});
		} else {
			let subscription = client.subscription.as_ref().ok_or("not_subscribed")?;
			if subscription.instance_id != instance_id {
				return Err("not_subscribed");
			}
			let session_id = payload
				.get("sessionId")
				.and_then(Value::as_str)
				.ok_or("invalid_payload")?;
			if session_id != subscription.session_id {
				return Err("stale_session");
			}
		}
		if let Some(key) = pending_key {
			state.pending_routes.insert(key, PendingRoute {
				instance_id:           instance_id.to_owned(),
				desktop_connection_id: instance.connection_id.clone(),
				kind:                  match payload_type {
					"report" => RouteKind::Report,
					"quota_reset" => RouteKind::QuotaReset,
					"block_text" => RouteKind::BlockText,
					"file_download" => RouteKind::FileDownload,
					"project_files" => RouteKind::ProjectFiles,
					"resume_sessions" => RouteKind::ResumeSessions,
					"resume_session" => RouteKind::ResumeSession,
					_ => RouteKind::Session,
				},
				operation:             if payload_type == "report" {
					report
				} else if payload_type == "quota_reset" {
					payload
						.get("action")
						.and_then(Value::as_str)
						.map(str::to_owned)
				} else if payload_type == "project_files" {
					payload
						.get("path")
						.and_then(Value::as_str)
						.map(str::to_owned)
				} else if payload_type == "file_download" {
					payload
						.get("path")
						.and_then(Value::as_str)
						.zip(payload.get("offset").and_then(Value::as_u64))
						.map(|(path, offset)| format!("{path}\n{offset}"))
				} else {
					None
				},
				started_at:            Instant::now(),
			});
		}
		Ok((instance.connection_id, actor_value(&client, connection_id)))
	}

	fn deliver(
		&self,
		connection_id: &str,
		to: &str,
		payload: Value,
	) -> Result<(String, Value, bool), &'static str> {
		let mut state = self.state.lock().map_err(|_| "unavailable")?;
		let source = state
			.connections
			.get(connection_id)
			.ok_or("not_authenticated")?;
		let instance_id = source
			.registered_instance
			.clone()
			.ok_or("instance_not_registered")?;
		let instance = state
			.instances
			.get(&instance_id)
			.ok_or("instance_not_registered")?;
		if instance.connection_id != connection_id {
			return Err("instance_not_registered");
		}
		if !instance.online {
			return Err("instance_offline");
		}
		let payload_type = payload
			.get("type")
			.and_then(Value::as_str)
			.ok_or("invalid_payload")?;
		let request_key = message_id_key(&payload).map(|id| (to.to_owned(), id));
		let pending = request_key
			.as_ref()
			.and_then(|key| state.pending_routes.get(key))
			.cloned();
		if matches!(payload_type, "report" | "quota_reset" | "error") {
			let key = request_key.as_ref().ok_or("request_not_found")?;
			let pending = pending.as_ref().ok_or("request_not_found")?;
			if pending.instance_id != instance_id || pending.desktop_connection_id != connection_id {
				return Err("request_not_found");
			}
			let recipient = state.connections.get(to).ok_or("target_offline")?;
			if matches!(pending.kind, RouteKind::Report | RouteKind::QuotaReset) {
				if !can_view_instances(recipient.device.kind) {
					return Err("phone_required");
				}
				if payload.get("sessionId").is_some() {
					return Err("invalid_payload");
				}
				if pending.kind == RouteKind::Report {
					if payload_type == "quota_reset"
						|| (payload_type == "report"
							&& (payload.get("instanceId").and_then(Value::as_str)
								!= Some(&pending.instance_id)
								|| payload.get("report").and_then(Value::as_str)
									!= pending.operation.as_deref()))
					{
						return Err("invalid_payload");
					}
				} else if payload_type == "report"
					|| (payload_type == "quota_reset"
						&& (payload.get("instanceId").and_then(Value::as_str)
							!= Some(&pending.instance_id)
							|| payload.get("action").and_then(Value::as_str)
								!= pending.operation.as_deref()
							|| !quota_reset_reply_matches(&payload, pending.operation.as_deref())))
				{
					return Err("invalid_payload");
				}
				if payload_type == "error"
					&& (!payload.as_object().is_some_and(|object| {
						has_only_fields(object, &["type", "id", "code", "message"])
					}) || !payload
						.get("code")
						.and_then(Value::as_str)
						.is_some_and(valid_identifier)
						|| !payload
							.get("message")
							.and_then(Value::as_str)
							.is_some_and(|message| valid_text(message, 1024)))
				{
					return Err("invalid_payload");
				}
				state.pending_routes.remove(key);
				return Ok((instance_id, payload, true));
			}
			if matches!(payload_type, "report" | "quota_reset") {
				return Err("request_not_found");
			}
		}
		if payload_type == "error" && pending.is_none() {
			return Err("request_not_found");
		}
		if let Some(pending) = pending.as_ref()
			&& (pending.instance_id != instance_id
				|| pending.desktop_connection_id != connection_id
				|| matches!(pending.kind, RouteKind::Report | RouteKind::QuotaReset)
				|| (pending.kind == RouteKind::BlockText
					&& !matches!(payload_type, "block_text" | "error"))
				|| (pending.kind == RouteKind::FileDownload
					&& !matches!(payload_type, "file_download_chunk" | "error"))
				|| (pending.kind == RouteKind::ProjectFiles
					&& !matches!(payload_type, "project_files_result" | "error"))
				|| (pending.kind == RouteKind::ResumeSessions
					&& !matches!(payload_type, "resume_sessions" | "error"))
				|| (pending.kind == RouteKind::ResumeSession
					&& !matches!(payload_type, "ack" | "error")))
		{
			return Err("request_not_found");
		}
		if payload_type == "block_text"
			&& pending
				.as_ref()
				.is_none_or(|pending| pending.kind != RouteKind::BlockText)
		{
			return Err("request_not_found");
		}
		if payload_type == "file_download_chunk"
			&& pending
				.as_ref()
				.is_none_or(|pending| pending.kind != RouteKind::FileDownload)
		{
			return Err("request_not_found");
		}
		if payload_type == "project_files_result"
			&& pending
				.as_ref()
				.is_none_or(|pending| pending.kind != RouteKind::ProjectFiles)
		{
			return Err("request_not_found");
		}
		if payload_type == "resume_sessions"
			&& pending
				.as_ref()
				.is_none_or(|pending| pending.kind != RouteKind::ResumeSessions)
		{
			return Err("request_not_found");
		}
		let recipient = state.connections.get(to).ok_or("target_offline")?;
		if !can_view_instances(recipient.device.kind)
			|| recipient
				.subscription
				.as_ref()
				.is_none_or(|subscription| subscription.instance_id != instance_id)
		{
			return Err("target_not_subscribed");
		}
		if payload_type == "block_text"
			&& recipient
				.subscription
				.as_ref()
				.map(|subscription| subscription.session_id.as_str())
				!= payload.get("sessionId").and_then(Value::as_str)
		{
			return Err("stale_session");
		}
		if payload_type == "file_download_chunk" {
			if recipient
				.subscription
				.as_ref()
				.map(|subscription| subscription.session_id.as_str())
				!= payload.get("sessionId").and_then(Value::as_str)
			{
				return Err("stale_session");
			}
			let operation = pending
				.as_ref()
				.and_then(|pending| pending.operation.as_deref());
			let actual_operation = payload
				.get("path")
				.and_then(Value::as_str)
				.zip(payload.get("offset").and_then(Value::as_u64))
				.map(|(path, offset)| format!("{path}\n{offset}"));
			if operation != actual_operation.as_deref() {
				return Err("invalid_payload");
			}
		}
		if payload_type == "project_files_result" {
			if recipient
				.subscription
				.as_ref()
				.map(|subscription| subscription.session_id.as_str())
				!= payload.get("sessionId").and_then(Value::as_str)
			{
				return Err("stale_session");
			}
			if pending
				.as_ref()
				.and_then(|pending| pending.operation.as_deref())
				!= payload.get("path").and_then(Value::as_str)
			{
				return Err("invalid_payload");
			}
		}
		if payload_type == "delta"
			&& recipient
				.subscription
				.as_ref()
				.map(|subscription| subscription.session_id.as_str())
				!= payload.get("sessionId").and_then(Value::as_str)
		{
			return Err("stale_session");
		}
		if matches!(payload.get("type").and_then(Value::as_str), Some("snapshot" | "subscribed"))
			&& let Some(session_id) = payload.get("sessionId").and_then(Value::as_str)
			&& let Some(subscription) = state
				.connections
				.get_mut(to)
				.and_then(|recipient| recipient.subscription.as_mut())
		{
			session_id.clone_into(&mut subscription.session_id);
		}
		if pending.is_some()
			&& let Some(key) = request_key
		{
			state.pending_routes.remove(&key);
		}
		Ok((instance_id, payload, false))
	}

	fn update_instance_computer(&self, computer_id: &str, computer: &Computer) -> Vec<String> {
		let mut removed = Vec::new();
		let Ok(mut state) = self.state.lock() else {
			return removed;
		};
		for client in state.connections.values_mut() {
			if client
				.device
				.computer
				.as_ref()
				.is_some_and(|item| item.computer_id == computer_id)
			{
				client.device.computer = Some(computer.clone());
			}
		}
		if !computer.enabled {
			removed = state
				.instances
				.values()
				.filter(|instance| instance.computer.computer_id == computer_id)
				.map(|instance| instance.instance_id.clone())
				.collect();
		}
		removed
	}

	fn broadcast_instance(&self, instance_id: &str) {
		let (instance, watchers) = {
			let Ok(state) = self.state.lock() else {
				return;
			};
			let Some(instance) = state.instances.get(instance_id) else {
				return;
			};
			(
				instance_value(instance),
				state
					.connections
					.iter()
					.filter(|(_, client)| client.watching_instances)
					.map(|(connection_id, _)| connection_id.clone())
					.collect::<Vec<_>>(),
			)
		};
		let message = json!({"v":1,"type":"instance","instance":instance});
		for watcher in watchers {
			self.enqueue(&watcher, message.clone());
		}
	}

	fn broadcast_instance_remove(&self, instance_id: &str) {
		let watchers = self.state.lock().map_or_else(
			|_| Vec::new(),
			|state| {
				state
					.connections
					.iter()
					.filter(|(_, client)| client.watching_instances)
					.map(|(connection_id, _)| connection_id.clone())
					.collect::<Vec<_>>()
			},
		);
		let message = json!({"v":1,"type":"instance_remove","instanceId":instance_id});
		for watcher in watchers {
			self.enqueue(&watcher, message.clone());
		}
	}

	fn notify(
		&self,
		connection_id: &str,
		kind: &str,
		session_id: &str,
		recipient: &str,
		target_device_id: Option<&str>,
		request_id: Option<&str>,
	) -> Result<(), &'static str> {
		let (instance, phones) = {
			let state = self.state.lock().map_err(|_| "unavailable")?;
			let client = state
				.connections
				.get(connection_id)
				.cloned()
				.ok_or("not_authenticated")?;
			let instance_id = client
				.registered_instance
				.as_deref()
				.ok_or("instance_not_registered")?;
			let instance = state
				.instances
				.get(instance_id)
				.cloned()
				.ok_or("instance_not_registered")?;
			if !instance.online {
				return Err("instance_offline");
			}
			if instance.status.get("sessionId").and_then(Value::as_str) != Some(session_id) {
				return Err("stale_session");
			}
			if recipient == "device" && target_device_id.is_none() {
				return Err("invalid_recipient");
			}
			if recipient != "device" && target_device_id.is_some() {
				return Err("invalid_recipient");
			}
			if recipient != "all" && recipient != "owner" && recipient != "device" {
				return Err("invalid_recipient");
			}
			let mut seen_devices = HashSet::new();
			let phones = state
				.connections
				.iter()
				.filter_map(|(id, phone)| {
					let matches_recipient = phone.device.kind == DeviceKind::Phone
						&& match recipient {
							"all" => true,
							"owner" => phone.device.identity_slot == client.device.identity_slot,
							"device" => phone.device.device_id == target_device_id.unwrap_or_default(),
							_ => false,
						};
					(matches_recipient && seen_devices.insert(phone.device.device_id.clone()))
						.then(|| (id.clone(), phone.device.device_id.clone()))
				})
				.collect::<Vec<_>>();
			(instance, phones)
		};
		if let Some(target_device_id) = target_device_id
			&& !self
				.store
				.is_active_phone(target_device_id)
				.map_err(|_| "unavailable")?
		{
			return Err("invalid_recipient");
		}
		let mut notification = json!({
			"v": 1,
			"type": "notification",
			"kind": kind,
			"instanceId": instance.instance_id,
			"sessionId": session_id,
			"at": now_ms()
		});
		if let Some(request_id) = request_id {
			notification["requestId"] = Value::String(request_id.to_owned());
		}
		let mut online_devices = HashSet::new();
		for (phone, device_id) in phones {
			if self.enqueue(&phone, notification.clone()) {
				online_devices.insert(device_id);
			}
		}

		if let Some(origin) = self.push_origin.as_ref() {
			let targets = self
				.store
				.push_targets(
					&self
						.get_client(connection_id)
						.ok_or("not_authenticated")?
						.device,
					recipient,
					target_device_id,
				)
				.map_err(|_| "unavailable")?;
			let urls = push_urls_for_offline(origin, &targets, &online_devices);
			if !urls.is_empty()
				&& let Ok(body) = serde_json::to_string(&notification)
			{
				let _ = self.push_tx.try_send(PushBatch { urls, body });
			}
		}
		Ok(())
	}
}

#[derive(Clone)]
struct WsState {
	relay:              Arc<Relay>,
	heartbeat_interval: Duration,
	heartbeat_timeout:  Duration,
}

pub async fn serve(config: &Config) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
	install_tls_crypto_provider();
	config.validate()?;
	config.verify_certificate(&config.certificate)?;
	let store = Arc::new(Store::open(&config.database)?);
	let relay = Relay::new(store, config.push_origin_url()?)?;
	let router = Router::new()
		.route("/v1", get(websocket))
		.with_state(WsState {
			relay:              relay.clone(),
			heartbeat_interval: HEARTBEAT_INTERVAL,
			heartbeat_timeout:  HEARTBEAT_TIMEOUT,
		});
	let address: SocketAddr = config.listen.parse()?;
	let tls = axum_server::tls_rustls::RustlsConfig::from_pem_file(
		&config.certificate,
		&config.private_key,
	)
	.await?;
	let handle = axum_server::Handle::new();
	let admin_relay = relay.clone();
	let admin_path = config.admin_socket.clone();
	#[cfg(unix)]
	tokio::spawn(async move {
		if let Err(error) = run_admin_socket(&admin_path, admin_relay).await {
			tracing::error!("remote admin socket stopped: {error}");
		}
	});
	#[cfg(not(unix))]
	let _ = (admin_relay, admin_path);

	let server = axum_server::bind_rustls(address, tls.clone())
		.handle(handle.clone())
		.serve(router.into_make_service_with_connect_info::<SocketAddr>());
	tokio::pin!(server);
	let mut terminate = termination_signal()?;
	let mut reload = reload_signal()?;
	loop {
		tokio::select! {
			result = &mut server => return result.map_err(Into::into),
			_ = terminate.recv() => {
				handle.graceful_shutdown(Some(Duration::from_secs(10)));
				return server.await.map_err(Into::into);
			}
			_ = reload.recv() => {
				config.verify_certificate(&config.certificate)?;
				tls.reload_from_pem_file(&config.certificate, &config.private_key).await?;
				tracing::info!("remote TLS certificate reloaded");
			}
		}
	}
}

fn install_tls_crypto_provider() {
	if rustls::crypto::CryptoProvider::get_default().is_none() {
		let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
	}
}

pub async fn serve_acme(config: &Config) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
	config.validate()?;
	let webroot = Arc::new(config.acme_webroot.clone());
	let app = Router::new()
		.route("/.well-known/acme-challenge/{token}", get(acme_challenge))
		.fallback(|| async { StatusCode::NOT_FOUND })
		.with_state(webroot);
	let address: SocketAddr = config.http_listen.parse()?;
	let listener = tokio::net::TcpListener::bind(address).await?;
	axum::serve(listener, app)
		.with_graceful_shutdown(wait_for_shutdown())
		.await?;
	Ok(())
}

pub fn check_certificate(config: &Config, warn_days: u64) -> Result<(), ConfigError> {
	config.validate()?;
	let not_after = config.verify_certificate(&config.certificate)?;
	let now = now_ms() / 1_000;
	let remaining = not_after.saturating_sub(now);
	let warning_seconds = warn_days.saturating_mul(24 * 60 * 60).min(i64::MAX as u64) as i64;
	if remaining <= warning_seconds {
		return Err(ConfigError::ExpiringSoon);
	}
	Ok(())
}

async fn acme_challenge(
	AxumState(webroot): AxumState<Arc<std::path::PathBuf>>,
	axum::extract::Path(token): axum::extract::Path<String>,
) -> impl IntoResponse {
	if token.is_empty()
		|| token.len() > 128
		|| !token
			.bytes()
			.all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
	{
		return StatusCode::NOT_FOUND.into_response();
	}
	let path = acme_challenge_path(&webroot, &token);
	match tokio::fs::read(path).await {
		Ok(body) => (
			StatusCode::OK,
			[(header::CONTENT_TYPE, HeaderValue::from_static("application/octet-stream"))],
			body,
		)
			.into_response(),
		Err(_) => StatusCode::NOT_FOUND.into_response(),
	}
}

fn acme_challenge_path(webroot: &Path, token: &str) -> std::path::PathBuf {
	webroot
		.join(".well-known")
		.join("acme-challenge")
		.join(token)
}

async fn websocket(
	upgrade: WebSocketUpgrade,
	ConnectInfo(remote): ConnectInfo<SocketAddr>,
	AxumState(state): AxumState<WsState>,
) -> impl IntoResponse {
	upgrade
		.max_message_size(MAX_FRAME_BYTES)
		.max_frame_size(MAX_FRAME_BYTES)
		.max_write_buffer_size(MAX_FRAME_BYTES + 64 * 1024)
		.on_upgrade(move |socket| {
			connection_loop(
				socket,
				state.relay,
				remote.ip(),
				state.heartbeat_interval,
				state.heartbeat_timeout,
			)
		})
}

async fn connection_loop(
	mut socket: WebSocket,
	relay: Arc<Relay>,
	remote_ip: IpAddr,
	heartbeat_interval: Duration,
	heartbeat_timeout: Duration,
) {
	let (sender, mut receiver) = mpsc::channel(32);
	let cancellation = CancellationToken::new();
	let outbound = Outbound {
		sender,
		queued_bytes: Arc::new(AtomicUsize::new(0)),
		cancellation: cancellation.clone(),
		closing: Arc::new(AtomicBool::new(false)),
	};
	let mut connection_id = None;
	let mut device: Option<Device> = None;
	let mut heartbeat = tokio::time::interval_at(
		tokio::time::Instant::now() + heartbeat_interval,
		heartbeat_interval,
	);
	heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
	let mut pending_ping: Option<(tokio::time::Instant, Vec<u8>)> = None;
	loop {
		tokio::select! {
			() = cancellation.cancelled() => break,
			_ = heartbeat.tick() => {
				if device.as_ref().is_some_and(|device| device.kind == DeviceKind::Desktop) {
					if pending_ping
						.as_ref()
						.is_some_and(|(sent_at, _)| sent_at.elapsed() >= heartbeat_timeout)
					{
						break;
					}
					if pending_ping.is_none() {
						let payload = Uuid::new_v4().as_bytes().to_vec();
						if tokio::time::timeout(
							Duration::from_secs(10),
							socket.send(Message::Ping(payload.clone().into())),
						)
						.await
						.map_or(true, |result| result.is_err())
						{
							break;
						}
						pending_ping = Some((tokio::time::Instant::now(), payload));
					}
				}
			}
			queued = receiver.recv() => {
				let Some(queued) = queued else { break };
				queued.queued_bytes.fetch_sub(queued.bytes, Ordering::AcqRel);
				if tokio::time::timeout(Duration::from_secs(10), socket.send(queued.message)).await.map_or(true, |result| result.is_err()) {
					break;
				}
				if queued.close_after_send {
					break;
				}
			}
			frame = socket.recv(), if !outbound.closing.load(Ordering::Acquire) => {
				let Some(frame) = frame else { break };
				let Ok(message) = frame else { break };
				match message {
					Message::Text(text) => {
						if text.len() > MAX_FRAME_BYTES {
							send_error_direct(&mut socket, None, "frame_too_large", "Frame exceeds the relay limit").await;
							break;
						}
						let parsed = serde_json::from_str::<Value>(&text);
						let Ok(value) = parsed else {
							send_error_direct(&mut socket, None, "invalid_json", "Frame must be a JSON object").await;
							continue;
						};
						if !value.is_object() || value.get("v").and_then(Value::as_u64) != Some(1) {
							send_error_direct(&mut socket, message_id(&value).as_ref(), "invalid_version", "Unsupported frame version").await;
							continue;
						}
						if connection_id.is_none() {
							match authenticate_frame(&mut socket, &relay, &outbound, remote_ip, &value).await {
								Ok(Some((id, authenticated_device))) => {
									connection_id = Some(id);
									device = Some(authenticated_device);
								}
								Ok(None) => {}
								Err(()) => break,
							}
						} else if let (Some(id), Some(authenticated_device)) = (connection_id.as_deref(), device.as_ref()) {
							handle_authenticated(&relay, &outbound, id, authenticated_device, remote_ip, &value);
						}
					}
					Message::Ping(payload) => {
						if socket.send(Message::Pong(payload)).await.is_err() {
							break;
						}
					}
					Message::Pong(payload) => {
						if pending_ping
							.as_ref()
							.is_some_and(|(_, expected)| expected.as_slice() == payload.as_ref())
						{
							pending_ping = None;
						}
					}
					Message::Close(_) => {
						let _ = tokio::time::timeout(Duration::from_secs(10), socket.flush()).await;
						break;
					}
					Message::Binary(_) => {
						send_error_direct(&mut socket, None, "text_only", "Only UTF-8 JSON text frames are supported").await;
					}
				}
			}
		}
	}
	if let Some(connection_id) = connection_id.as_deref() {
		relay.remove_connection(connection_id);
	}
}

async fn authenticate_frame(
	socket: &mut WebSocket,
	relay: &Arc<Relay>,
	outbound: &Outbound,
	remote_ip: IpAddr,
	frame: &Value,
) -> Result<Option<(String, Device)>, ()> {
	let kind = frame.get("type").and_then(Value::as_str);
	let id = message_id(frame);
	if kind == Some("activate") && !relay.activation_limiter.allow(remote_ip) {
		send_error_direct(socket, id.as_ref(), "rate_limited", "Too many enrollment attempts").await;
		return Ok(None);
	}
	if kind == Some("auth") && !relay.auth_limiter.reserve_auth(remote_ip) {
		send_error_direct(
			socket,
			id.as_ref(),
			"rate_limited",
			"Too many failed authentication attempts",
		)
		.await;
		return Ok(None);
	}
	if matches!(kind, Some("activate" | "auth")) && id.is_none() {
		if kind == Some("auth") {
			relay.auth_limiter.finish_auth(remote_ip, true);
		}
		send_error_direct(socket, None, "invalid_request", "Request ID is required").await;
		return Ok(None);
	}
	match kind {
		Some("activate") => {
			let Some(code) = frame.get("code").and_then(Value::as_str) else {
				send_error_direct(
					socket,
					id.as_ref(),
					"invalid_request",
					"Activation details are required",
				)
				.await;
				return Ok(None);
			};
			let name = match frame.get("name") {
				None => None,
				Some(Value::String(name)) => Some(name.as_str()),
				Some(_) => {
					send_error_direct(
						socket,
						id.as_ref(),
						"invalid_request",
						"Activation name is invalid",
					)
					.await;
					return Ok(None);
				},
			};
			let Some(label) = frame.get("label").and_then(Value::as_str) else {
				send_error_direct(
					socket,
					id.as_ref(),
					"invalid_request",
					"Activation details are required",
				)
				.await;
				return Ok(None);
			};
			let device_kind = match frame.get("kind").and_then(Value::as_str) {
				Some("phone") => DeviceKind::Phone,
				Some("desktop") => DeviceKind::Desktop,
				_ => {
					send_error_direct(
						socket,
						id.as_ref(),
						"invalid_request",
						"Activation details are invalid",
					)
					.await;
					return Ok(None);
				},
			};
			match relay
				.store
				.activate_with_optional_name(code, name, device_kind, label)
			{
				Ok((credential, device)) => {
					let response = json!({
						"v":1,"type":"activated","id":id,
						"credential":credential,
						"identityId":device.identity_id,
						"name":device.name,
						"deviceId":device.device_id,
						"kind":device.kind.as_str(),
						"label":device.label
					});
					send_direct(socket, response).await.map_err(|_| ())?;
				},
				Err(error) => {
					send_error_direct(
						socket,
						id.as_ref(),
						store_error_code(&error),
						store_error_message(&error),
					)
					.await;
				},
			}
		},
		Some("auth") => {
			let Some(credential) = frame.get("credential").and_then(Value::as_str) else {
				relay.auth_limiter.finish_auth(remote_ip, true);
				send_error_direct(
					socket,
					id.as_ref(),
					"invalid_request",
					"Device credential is required",
				)
				.await;
				return Ok(None);
			};
			match relay.store.authenticate(credential) {
				Ok(authenticated) => {
					let connection_id = Uuid::new_v4().to_string();
					let client = Client {
						device:              authenticated.clone(),
						outbound:            outbound.clone(),
						cancellation:        outbound.cancellation.clone(),
						registered_instance: None,
						registered_launcher: false,
						subscription:        None,
						watching_instances:  false,
						watching_launchers:  false,
					};
					match relay.register_authenticated_connection(&connection_id, client) {
						Ok(true) => {},
						Ok(false) => {
							relay.auth_limiter.finish_auth(remote_ip, false);
							send_error_direct(
								socket,
								id.as_ref(),
								"server_busy",
								"The relay connection limit has been reached",
							)
							.await;
							return Err(());
						},
						Err(error) => {
							relay
								.auth_limiter
								.finish_auth(remote_ip, matches!(&error, StoreError::Credential));
							send_error_direct(
								socket,
								id.as_ref(),
								store_error_code(&error),
								store_error_message(&error),
							)
							.await;
							return Err(());
						},
					}
					relay.auth_limiter.finish_auth(remote_ip, false);
					let mut response = json!({
						"v":1,
						"type":"authenticated",
						"id":id,
						"connectionId":connection_id,
						"identityId":authenticated.identity_id,
						"name":authenticated.name,
						"deviceId":authenticated.device_id,
						"kind":authenticated.kind.as_str(),
						"label":authenticated.label
					});
					if let Some(computer) = &authenticated.computer {
						response["computer"] = serde_json::to_value(computer).unwrap_or(Value::Null);
					}
					if send_direct(socket, response).await.is_err() {
						relay.remove_connection(&connection_id);
						return Err(());
					}
					return Ok(Some((connection_id, authenticated)));
				},
				Err(error) => {
					relay
						.auth_limiter
						.finish_auth(remote_ip, matches!(&error, StoreError::Credential));
					send_error_direct(
						socket,
						id.as_ref(),
						store_error_code(&error),
						store_error_message(&error),
					)
					.await;
				},
			}
		},
		_ => {
			send_error_direct(
				socket,
				id.as_ref(),
				"authentication_required",
				"Activate or authenticate first",
			)
			.await;
		},
	}
	Ok(None)
}

fn handle_authenticated(
	relay: &Arc<Relay>,
	outbound: &Outbound,
	connection_id: &str,
	_device: &Device,
	remote_ip: IpAddr,
	frame: &Value,
) {
	let id = message_id(frame);
	let Some(kind) = frame.get("type").and_then(Value::as_str) else {
		send_error(outbound, id.as_ref(), "invalid_request", "Message type is required");
		return;
	};
	if requires_message_id(kind) && id.is_none() {
		send_error(outbound, None, "invalid_request", "Request ID is required");
		return;
	}
	let result = match kind {
		"pair_begin" => handle_pair_begin(relay, connection_id, frame, id.as_ref()),
		"pair_cancel" => handle_pair_cancel(relay, connection_id, id.as_ref()),
		"pair_confirm" => handle_pair_confirm(relay, connection_id, remote_ip, frame, id.as_ref()),
		"set_enabled" => handle_set_enabled(relay, connection_id, frame, id.as_ref()),
		"devices_get" => handle_devices_get(relay, connection_id, id.as_ref()),
		"identity_rename" => handle_identity_rename(relay, connection_id, frame, id.as_ref()),
		"device_revoke" => handle_device_revoke(relay, connection_id, frame, id.as_ref()),
		"push_set" => handle_push_set(relay, connection_id, frame, id.as_ref()),
		"register" => handle_register(relay, connection_id, frame, id.as_ref()),
		"launch_register" => handle_launch_register(relay, connection_id, frame, id.as_ref()),
		"launch_result" => handle_launch_result(relay, connection_id, frame),
		"launch_directory_request" => handle_launch_directory_request(relay, connection_id, frame),
		"launch_directory_result" => handle_launch_directory_result(relay, connection_id, frame),
		"launch_notify" => handle_launch_notify(relay, connection_id, frame, id.as_ref()),
		"launchers_get" => handle_launchers_get(relay, connection_id, id.as_ref()),
		"launch_request" => handle_launch_request(relay, connection_id, frame),
		"launch_decide" => handle_launch_decide(relay, connection_id, frame, id.as_ref()),
		"launch_check" => handle_launch_check(relay, connection_id, frame),
		"status" => handle_status(relay, connection_id, frame, id.as_ref()),
		"instances_get" => handle_instances_get(relay, connection_id, id.as_ref()),
		"send" => handle_send(relay, connection_id, frame),
		"deliver" => handle_deliver(relay, connection_id, frame, id.as_ref()),
		"notify" => handle_notify(relay, connection_id, frame, id.as_ref()),
		_ => {
			send_error(outbound, id.as_ref(), "unknown_type", "Unsupported message type");
			return;
		},
	};
	if let Err((code, message)) = result {
		send_error(outbound, id.as_ref(), code, message);
	}
}

fn handle_pair_begin(
	relay: &Relay,
	connection_id: &str,
	frame: &Value,
	id: Option<&Value>,
) -> Result<(), (&'static str, &'static str)> {
	let client = relay
		.get_client(connection_id)
		.ok_or(("not_authenticated", "Authenticate first"))?;
	let label = frame
		.get("label")
		.and_then(Value::as_str)
		.ok_or(("invalid_request", "Computer label is required"))?;
	match relay.store.begin_pairing(&client.device, label) {
		Ok((code, expires_at, _)) => {
			relay.enqueue(
				connection_id,
				json!({"v":1,"type":"pair_challenge","id":id,"code":code,"expiresAt":expires_at}),
			);
			Ok(())
		},
		Err(error) => Err((store_error_code(&error), store_error_message(&error))),
	}
}

fn handle_pair_cancel(
	relay: &Relay,
	connection_id: &str,
	id: Option<&Value>,
) -> Result<(), (&'static str, &'static str)> {
	let client = relay
		.get_client(connection_id)
		.ok_or(("not_authenticated", "Authenticate first"))?;
	relay
		.store
		.cancel_pairing(&client.device)
		.map_err(|error| (store_error_code(&error), store_error_message(&error)))?;
	relay.enqueue(connection_id, ok_message(id));
	Ok(())
}

fn handle_pair_confirm(
	relay: &Relay,
	connection_id: &str,
	remote_ip: IpAddr,
	frame: &Value,
	id: Option<&Value>,
) -> Result<(), (&'static str, &'static str)> {
	let client = relay
		.get_client(connection_id)
		.ok_or(("not_authenticated", "Authenticate first"))?;
	if !relay.pairing_limiter.reserve_pairing(remote_ip) {
		return Err(("rate_limited", "Too many failed pairing attempts"));
	}
	let Some(code) = frame.get("code").and_then(Value::as_str) else {
		relay.pairing_limiter.finish_pairing(remote_ip, true);
		return Err(("invalid_request", "Pairing code is required"));
	};
	let paired = match relay.store.confirm_pairing(&client.device, code) {
		Ok(paired) => {
			relay.pairing_limiter.finish_pairing(remote_ip, false);
			paired
		},
		Err(error) => {
			let failed =
				matches!(&error, StoreError::PairingCode | StoreError::Forbidden | StoreError::Invalid);
			relay.pairing_limiter.finish_pairing(remote_ip, failed);
			return Err((store_error_code(&error), store_error_message(&error)));
		},
	};
	relay.update_device_computer(&paired.desktop_device_id, Some(paired.computer.clone()));
	let response = json!({
		"v":1,
		"type":"paired",
		"id":id,
		"computer":paired.computer,
		"ownerId":client.device.identity_id,
		"ownerName":client.device.name
	});
	relay.enqueue(connection_id, response.clone());
	let mut owner_message = response;
	if let Some(object) = owner_message.as_object_mut() {
		object.remove("id");
	}
	relay.send_to_device(&paired.desktop_device_id, owner_message);
	Ok(())
}

fn handle_set_enabled(
	relay: &Relay,
	connection_id: &str,
	frame: &Value,
	id: Option<&Value>,
) -> Result<(), (&'static str, &'static str)> {
	let client = relay
		.get_client(connection_id)
		.ok_or(("not_authenticated", "Authenticate first"))?;
	let enabled = frame
		.get("enabled")
		.and_then(Value::as_bool)
		.ok_or(("invalid_request", "Enabled must be a boolean"))?;
	let computer = relay
		.store
		.set_computer_enabled(&client.device, enabled)
		.map_err(|error| (store_error_code(&error), store_error_message(&error)))?;
	relay.send_computer_update(&client.device.device_id, connection_id, &computer);
	let remove = relay.update_instance_computer(&computer.computer_id, &computer);
	for instance_id in remove {
		relay.remove_instance(&instance_id);
	}
	if !enabled {
		relay.remove_launcher(&computer.computer_id, "Computer is disabled");
	}
	relay.enqueue(connection_id, json!({"v":1,"type":"computer","id":id,"computer":computer}));
	Ok(())
}

fn handle_devices_get(
	relay: &Relay,
	connection_id: &str,
	id: Option<&Value>,
) -> Result<(), (&'static str, &'static str)> {
	let client = relay
		.get_client(connection_id)
		.ok_or(("not_authenticated", "Authenticate first"))?;
	let devices = relay
		.store
		.list_devices(&client.device)
		.map_err(|error| (store_error_code(&error), store_error_message(&error)))?;
	relay.enqueue(connection_id, json!({"v":1,"type":"devices","id":id,"devices":devices}));
	Ok(())
}

fn handle_identity_rename(
	relay: &Relay,
	connection_id: &str,
	frame: &Value,
	id: Option<&Value>,
) -> Result<(), (&'static str, &'static str)> {
	let client = relay
		.get_client(connection_id)
		.ok_or(("not_authenticated", "Authenticate first"))?;
	let name = frame
		.get("name")
		.and_then(Value::as_str)
		.ok_or(("invalid_request", "Identity name is required"))?;
	let name = relay
		.store
		.rename_identity(&client.device, name)
		.map_err(|error| (store_error_code(&error), store_error_message(&error)))?;
	relay.enqueue(
		connection_id,
		json!({
			"v":1,
			"type":"identity_renamed",
			"id":id,
			"identityId":client.device.identity_id,
			"name":name
		}),
	);
	relay.update_identity_name(&client.device.identity_id, &name);
	Ok(())
}

fn handle_device_revoke(
	relay: &Relay,
	connection_id: &str,
	frame: &Value,
	id: Option<&Value>,
) -> Result<(), (&'static str, &'static str)> {
	let client = relay
		.get_client(connection_id)
		.ok_or(("not_authenticated", "Authenticate first"))?;
	let target_device_id = frame
		.get("deviceId")
		.and_then(Value::as_str)
		.ok_or(("invalid_request", "Device ID is required"))?;
	let identity_id = relay
		.store
		.revoke_device(&client.device, target_device_id)
		.map_err(|error| (store_error_code(&error), store_error_message(&error)))?;
	let revokes_requester = target_device_id == client.device.device_id;
	relay.revoke_device(target_device_id, &identity_id, revokes_requester.then_some(connection_id));
	if revokes_requester {
		client.outbound.send_then_close(ok_message(id));
	} else {
		relay.enqueue(connection_id, ok_message(id));
	}
	Ok(())
}

fn handle_push_set(
	relay: &Relay,
	connection_id: &str,
	frame: &Value,
	id: Option<&Value>,
) -> Result<(), (&'static str, &'static str)> {
	let client = relay
		.get_client(connection_id)
		.ok_or(("not_authenticated", "Authenticate first"))?;
	let endpoint = frame
		.get("endpoint")
		.ok_or(("invalid_request", "Endpoint is required"))?;
	let topic = match endpoint {
		Value::Null => None,
		Value::String(endpoint) => {
			let origin = relay
				.push_origin
				.as_ref()
				.ok_or(("push_disabled", "Notifications are not configured"))?;
			Some(
				validate_push_endpoint(origin, endpoint)
					.ok_or(("invalid_endpoint", "Endpoint is not an allowed UnifiedPush topic"))?,
			)
		},
		_ => return Err(("invalid_request", "Endpoint must be a URI or null")),
	};
	relay
		.store
		.set_push_topic(&client.device, topic.as_deref())
		.map_err(|error| (store_error_code(&error), store_error_message(&error)))?;
	relay.enqueue(connection_id, ok_message(id));
	Ok(())
}

fn handle_register(
	relay: &Relay,
	connection_id: &str,
	frame: &Value,
	id: Option<&Value>,
) -> Result<(), (&'static str, &'static str)> {
	let instance_id = frame
		.get("instanceId")
		.and_then(Value::as_str)
		.ok_or(("invalid_request", "Instance ID is required"))?;
	let status = frame
		.get("status")
		.cloned()
		.ok_or(("invalid_request", "Instance status is required"))?;
	validate_status(&status).map_err(|()| ("invalid_status", "Instance status is invalid"))?;
	let evicted = relay
		.register_instance(connection_id, instance_id, status)
		.map_err(|code| (code, "Instance cannot register"))?;
	if let Some(evicted) = evicted {
		relay.broadcast_instance_remove(&evicted);
	}
	relay.enqueue(connection_id, ok_message(id));
	relay.broadcast_instance(instance_id);
	relay.finish_registered_launches();
	Ok(())
}

fn handle_launch_register(
	relay: &Relay,
	connection_id: &str,
	frame: &Value,
	id: Option<&Value>,
) -> Result<(), (&'static str, &'static str)> {
	if serde_json::to_vec(frame).is_ok_and(|bytes| bytes.len() > MAX_LAUNCH_REGISTRATION_BYTES) {
		return Err(("payload_too_large", "Launcher registration exceeds the supported size limit"));
	}
	let (directory_mode, projects) = parse_launch_registration(frame)
		.ok_or(("invalid_payload", "Launcher options are invalid"))?;
	let computer_id = relay
		.get_client(connection_id)
		.and_then(|client| client.device.computer.map(|computer| computer.computer_id))
		.ok_or(("computer_not_enabled", "Paired computer is unavailable"))?;
	relay
		.register_launcher(connection_id, directory_mode, projects)
		.map_err(|code| (code, "Launcher cannot register"))?;
	relay.enqueue(connection_id, ok_message(id));
	relay.broadcast_launcher_presence(&computer_id, "online");
	Ok(())
}

fn handle_launch_result(
	relay: &Relay,
	connection_id: &str,
	frame: &Value,
) -> Result<(), (&'static str, &'static str)> {
	if !validate_launch_result_frame(frame) {
		return Err(("invalid_payload", "Launcher result is invalid"));
	}
	relay
		.accept_launch_result(connection_id, frame)
		.map_err(|code| (code, "Launcher result is outside an active request"))
}

fn handle_launch_directory_request(
	relay: &Relay,
	connection_id: &str,
	frame: &Value,
) -> Result<(), (&'static str, &'static str)> {
	if !validate_launch_directory_request_frame(frame) {
		return Err(("invalid_payload", "Directory request is invalid"));
	}
	relay
		.route_launch_directory_request(connection_id, frame)
		.map_err(|code| (code, "Directory request is outside an owner launcher"))?;
	Ok(())
}

fn handle_launch_directory_result(
	relay: &Relay,
	connection_id: &str,
	frame: &Value,
) -> Result<(), (&'static str, &'static str)> {
	if !validate_launch_directory_result_frame(frame) {
		return Err(("invalid_payload", "Directory result is invalid"));
	}
	relay
		.accept_launch_directory_result(connection_id, frame)
		.map_err(|code| (code, "Directory result is outside an active owner request"))
}

fn handle_launch_notify(
	relay: &Relay,
	connection_id: &str,
	frame: &Value,
	id: Option<&Value>,
) -> Result<(), (&'static str, &'static str)> {
	if !validate_launch_notify_frame(frame) {
		return Err(("invalid_payload", "Launcher notification is invalid"));
	}
	relay
		.notify_launch_owner(connection_id, frame)
		.map_err(|code| (code, "Launcher notification is outside an active request"))?;
	if id.is_some() {
		relay.enqueue(connection_id, ok_message(id));
	}
	Ok(())
}

fn handle_launchers_get(
	relay: &Relay,
	connection_id: &str,
	id: Option<&Value>,
) -> Result<(), (&'static str, &'static str)> {
	let launchers = relay
		.launcher_snapshot(connection_id)
		.map_err(|code| (code, "Launcher list is unavailable"))?;
	relay.enqueue(connection_id, json!({"v":1,"type":"launchers","id":id,"launchers":launchers}));
	Ok(())
}

fn handle_launch_request(
	relay: &Relay,
	connection_id: &str,
	frame: &Value,
) -> Result<(), (&'static str, &'static str)> {
	if !validate_launch_request_frame(frame) {
		return Err(("invalid_payload", "Launch request is invalid"));
	}
	relay
		.route_launch_request(connection_id, frame)
		.map_err(|code| (code, "Launch request is outside an active launcher"))
}

fn handle_launch_decide(
	relay: &Relay,
	connection_id: &str,
	frame: &Value,
	id: Option<&Value>,
) -> Result<(), (&'static str, &'static str)> {
	if !validate_launch_decision_frame(frame) {
		return Err(("invalid_payload", "Launch decision is invalid"));
	}
	relay
		.route_launch_decision(connection_id, frame)
		.map_err(|code| (code, "Launch decision is outside an active request"))?;
	relay.enqueue(connection_id, ok_message(id));
	Ok(())
}

fn handle_launch_check(
	relay: &Relay,
	connection_id: &str,
	frame: &Value,
) -> Result<(), (&'static str, &'static str)> {
	if !validate_launch_check_frame(frame) {
		return Err(("invalid_payload", "Launch request check is invalid"));
	}
	relay
		.check_launch_request(connection_id, frame)
		.map_err(|code| (code, "Launch request is no longer pending"))
}

fn handle_status(
	relay: &Relay,
	connection_id: &str,
	frame: &Value,
	id: Option<&Value>,
) -> Result<(), (&'static str, &'static str)> {
	let status = frame
		.get("status")
		.cloned()
		.ok_or(("invalid_request", "Instance status is required"))?;
	validate_status(&status).map_err(|()| ("invalid_status", "Instance status is invalid"))?;
	let instance_id = relay
		.update_status(connection_id, status)
		.map_err(|code| (code, "Instance status cannot be updated"))?;
	relay.broadcast_instance(&instance_id);
	relay.finish_registered_launches();
	if id.is_some() {
		relay.enqueue(connection_id, ok_message(id));
	}
	Ok(())
}

fn handle_instances_get(
	relay: &Relay,
	connection_id: &str,
	id: Option<&Value>,
) -> Result<(), (&'static str, &'static str)> {
	let instances = relay
		.instance_snapshot(connection_id)
		.map_err(|code| (code, "Instance list is unavailable"))?;
	relay.enqueue(connection_id, json!({"v":1,"type":"instances","id":id,"instances":instances}));
	Ok(())
}

fn handle_send(
	relay: &Relay,
	connection_id: &str,
	frame: &Value,
) -> Result<(), (&'static str, &'static str)> {
	let Some(instance_id) = frame.get("instanceId").and_then(Value::as_str) else {
		send_error(
			&relay
				.get_client(connection_id)
				.ok_or(("not_authenticated", "Authenticate first"))?
				.outbound,
			None,
			"invalid_request",
			"Instance ID is required",
		);
		return Ok(());
	};
	let mut payload = frame
		.get("payload")
		.cloned()
		.ok_or(("invalid_request", "Request payload is required"))?;
	let payload_type = payload
		.get("type")
		.and_then(Value::as_str)
		.ok_or(("invalid_payload", "Request payload is invalid"))?
		.to_owned();
	if !is_request_type(&payload_type) {
		send_error(
			&relay
				.get_client(connection_id)
				.ok_or(("not_authenticated", "Authenticate first"))?
				.outbound,
			message_id(&payload).as_ref(),
			"invalid_payload",
			"Request payload type is not supported",
		);
		return Ok(());
	}
	if !matches!(payload_type.as_str(), "unsubscribe" | "report" | "quota_reset")
		&& payload.get("sessionId").and_then(Value::as_str).is_none()
	{
		send_error(
			&relay
				.get_client(connection_id)
				.ok_or(("not_authenticated", "Authenticate first"))?
				.outbound,
			message_id(&payload).as_ref(),
			"invalid_payload",
			"Session ID is required",
		);
		return Ok(());
	}
	if payload_type == "history" {
		if payload
			.get("before")
			.is_some_and(|before| before.as_str().is_none_or(|value| value.len() > 512))
		{
			send_error(
				&relay
					.get_client(connection_id)
					.ok_or(("not_authenticated", "Authenticate first"))?
					.outbound,
				message_id(&payload).as_ref(),
				"invalid_payload",
				"History cursor is invalid",
			);
			return Ok(());
		}
		if payload
			.get("limit")
			.is_some_and(|limit| limit.as_u64().is_none())
		{
			send_error(
				&relay
					.get_client(connection_id)
					.ok_or(("not_authenticated", "Authenticate first"))?
					.outbound,
				message_id(&payload).as_ref(),
				"invalid_payload",
				"History limit is invalid",
			);
			return Ok(());
		}
		cap_history_limit(&mut payload);
	}
	if payload_type != "unsubscribe" && message_id(&payload).is_none() {
		send_error(
			&relay
				.get_client(connection_id)
				.ok_or(("not_authenticated", "Authenticate first"))?
				.outbound,
			None,
			"invalid_payload",
			"Request ID is required",
		);
		return Ok(());
	}
	if payload_type == "report" && report_range_is_valid(&payload) == Some(false) {
		send_error(
			&relay
				.get_client(connection_id)
				.ok_or(("not_authenticated", "Authenticate first"))?
				.outbound,
			message_id(&payload).as_ref(),
			"invalid_range",
			"Report range is not supported",
		);
		return Ok(());
	}
	if !validate_routed_request(&payload) {
		send_error(
			&relay
				.get_client(connection_id)
				.ok_or(("not_authenticated", "Authenticate first"))?
				.outbound,
			message_id(&payload).as_ref(),
			"invalid_payload",
			"Request payload exceeds a supported limit",
		);
		return Ok(());
	}
	if payload_type == "control_request" && payload.get("action").and_then(Value::as_str).is_none() {
		send_error(
			&relay
				.get_client(connection_id)
				.ok_or(("not_authenticated", "Authenticate first"))?
				.outbound,
			message_id(&payload).as_ref(),
			"invalid_payload",
			"Control action is required",
		);
		return Ok(());
	}
	if payload_type == "control_decide"
		&& (payload.get("requestId").and_then(Value::as_str).is_none()
			|| !matches!(
				payload.get("decision").and_then(Value::as_str),
				Some("allow_10m" | "allow_session" | "deny")
			)) {
		send_error(
			&relay
				.get_client(connection_id)
				.ok_or(("not_authenticated", "Authenticate first"))?
				.outbound,
			message_id(&payload).as_ref(),
			"invalid_payload",
			"Control decision is invalid",
		);
		return Ok(());
	}
	if payload_type == "control_revoke" && payload.get("grantId").and_then(Value::as_str).is_none() {
		send_error(
			&relay
				.get_client(connection_id)
				.ok_or(("not_authenticated", "Authenticate first"))?
				.outbound,
			message_id(&payload).as_ref(),
			"invalid_payload",
			"Grant ID is required",
		);
		return Ok(());
	}
	let (desktop_connection, actor) =
		match relay.route_request(connection_id, instance_id, payload.clone()) {
			Ok(route) => route,
			Err(code) => {
				send_error(
					&relay
						.get_client(connection_id)
						.ok_or(("not_authenticated", "Authenticate first"))?
						.outbound,
					message_id(&payload).as_ref(),
					code,
					"Request is outside the active route",
				);
				return Ok(());
			},
		};
	let forwarded = relay
		.enqueue(&desktop_connection, json!({"v":1,"type":"request","from":actor,"payload":payload}));
	if !forwarded {
		relay.remove_pending_route(connection_id, &payload);
		if payload_type == "report" {
			let requester = relay
				.get_client(connection_id)
				.ok_or(("not_authenticated", "Authenticate first"))?;
			send_error(
				&requester.outbound,
				message_id(&payload).as_ref(),
				"report_unavailable",
				"The report source is unavailable",
			);
		} else if payload_type == "quota_reset" {
			let requester = relay
				.get_client(connection_id)
				.ok_or(("not_authenticated", "Authenticate first"))?;
			send_error(
				&requester.outbound,
				message_id(&payload).as_ref(),
				"quota_reset_unavailable",
				"The quota reset source is unavailable",
			);
		}
	}
	Ok(())
}

fn handle_deliver(
	relay: &Relay,
	connection_id: &str,
	frame: &Value,
	id: Option<&Value>,
) -> Result<(), (&'static str, &'static str)> {
	let target = frame
		.get("to")
		.and_then(Value::as_str)
		.ok_or(("invalid_request", "Target connection ID is required"))?;
	let payload = frame
		.get("payload")
		.cloned()
		.ok_or(("invalid_request", "Response payload is required"))?;
	if payload.get("type").and_then(Value::as_str).is_none() || !validate_response_payload(&payload)
	{
		return Err(("invalid_payload", "Response payload is invalid"));
	}
	let (instance_id, payload, report_reply) = relay
		.deliver(connection_id, target, payload)
		.map_err(|code| (code, "Response is outside the active route"))?;
	let payload = if report_reply
		&& payload.get("type").and_then(Value::as_str) == Some("report")
		&& serde_json::to_vec(&payload).map_or(true, |frame| frame.len() > MAX_REPORT_RESPONSE_BYTES)
	{
		json!({
			"type":"error",
			"id":payload.get("id"),
			"code":"report_too_large",
			"message":"Report response exceeds the relay limit"
		})
	} else {
		payload
	};
	if !relay
		.enqueue(target, json!({"v":1,"type":"delivery","instanceId":instance_id,"payload":payload}))
		&& report_reply
	{
		return Err(("target_offline", "Report requester is unavailable"));
	}
	if id.is_some() {
		relay.enqueue(connection_id, ok_message(id));
	}
	Ok(())
}

fn handle_notify(
	relay: &Relay,
	connection_id: &str,
	frame: &Value,
	id: Option<&Value>,
) -> Result<(), (&'static str, &'static str)> {
	let kind = frame
		.get("kind")
		.and_then(Value::as_str)
		.ok_or(("invalid_request", "Notification kind is required"))?;
	if !matches!(kind, "complete" | "ask" | "control_request" | "control_decision") {
		return Err(("invalid_request", "Notification kind is invalid"));
	}
	let session_id = frame
		.get("sessionId")
		.and_then(Value::as_str)
		.ok_or(("invalid_request", "Session ID is required"))?;
	let recipient = frame
		.get("recipient")
		.and_then(Value::as_str)
		.ok_or(("invalid_request", "Notification recipient is required"))?;
	let target_device_id = frame.get("deviceId").and_then(Value::as_str);
	let request_id = frame.get("requestId").and_then(Value::as_str);
	if request_id.is_some_and(|request_id| request_id.is_empty() || request_id.len() > 128) {
		return Err(("invalid_request", "Request ID is invalid"));
	}
	relay
		.notify(connection_id, kind, session_id, recipient, target_device_id, request_id)
		.map_err(|code| (code, "Notification is outside the active route"))?;
	if id.is_some() {
		relay.enqueue(connection_id, ok_message(id));
	}
	Ok(())
}

fn requires_message_id(kind: &str) -> bool {
	!matches!(
		kind,
		"status"
			| "send"
			| "deliver"
			| "notify"
			| "launch_result"
			| "launch_directory_result"
			| "launch_notify"
	)
}

fn validate_status(status: &Value) -> Result<(), ()> {
	let Some(object) = status.as_object() else {
		return Err(());
	};
	for field in ["sessionId", "project", "title"] {
		let Some(value) = object.get(field).and_then(Value::as_str) else {
			return Err(());
		};
		if value.len() > 16 * 1024 || value.chars().any(char::is_control) {
			return Err(());
		}
	}
	if !matches!(object.get("state").and_then(Value::as_str), Some("working" | "waiting" | "idle")) {
		return Err(());
	}
	for field in ["elapsedMs", "contextUsed", "contextLimit", "subagentCount"] {
		if object
			.get(field)
			.is_some_and(|value| value.as_u64().is_none())
		{
			return Err(());
		}
	}
	if object.get("tokenRate").is_some_and(|value| {
		value
			.as_f64()
			.is_none_or(|number| !number.is_finite() || number < 0.0)
	}) {
		return Err(());
	}
	for field in ["model", "effort"] {
		if object
			.get(field)
			.is_some_and(|value| value.as_str().is_none_or(|text| text.len() > 512))
		{
			return Err(());
		}
	}
	if !validate_session_status_fields(object) {
		return Err(());
	}
	Ok(())
}

fn validate_session_status_fields(object: &serde_json::Map<String, Value>) -> bool {
	object
		.get("imagineModeEnabled")
		.is_none_or(Value::is_boolean)
		&& object.get("canCloseInstance").is_none_or(Value::is_boolean)
}

fn parse_launch_registration(frame: &Value) -> Option<(String, Vec<LaunchProject>)> {
	let object = frame.as_object()?;
	if serde_json::to_vec(frame).map_or(true, |frame| frame.len() > MAX_LAUNCH_REGISTRATION_BYTES)
		|| !has_only_fields(object, &["v", "type", "id", "directoryMode", "projects"])
		|| frame.get("v").and_then(Value::as_u64) != Some(1)
		|| frame.get("type").and_then(Value::as_str) != Some("launch_register")
		|| message_id(frame).is_none()
	{
		return None;
	}
	let directory_mode = frame
		.get("directoryMode")
		.and_then(Value::as_str)
		.unwrap_or("restricted");
	if !matches!(directory_mode, "owner" | "restricted") {
		return None;
	}
	let projects = frame.get("projects")?.as_array()?;
	if projects.is_empty() || projects.len() > MAX_LAUNCH_PROJECTS {
		return None;
	}
	let mut seen_projects = HashSet::new();
	let projects = projects
		.iter()
		.map(|project| {
			let project = project.as_object()?;
			if !has_only_fields(project, &["projectId", "label", "models", "effortsByModel"]) {
				return None;
			}
			let project_id = project.get("projectId")?.as_str()?;
			let label = project.get("label")?.as_str()?;
			let models = launch_option_list(project.get("models")?, MAX_LAUNCH_MODELS)?;
			let efforts_by_model_object = project.get("effortsByModel")?.as_object()?;
			if efforts_by_model_object.len() > models.len() {
				return None;
			}
			let mut efforts_by_model = HashMap::new();
			for (model, values) in efforts_by_model_object {
				if !models.iter().any(|known| known == model) {
					return None;
				}
				efforts_by_model.insert(model.clone(), launch_option_list(values, MAX_LAUNCH_EFFORTS)?);
			}
			if !valid_project_id(project_id)
				|| !valid_text(label, 256)
				|| label.is_empty()
				|| !seen_projects.insert(project_id.to_owned())
			{
				return None;
			}
			Some(LaunchProject {
				project_id: project_id.to_owned(),
				label: label.to_owned(),
				models,
				efforts_by_model,
			})
		})
		.collect::<Option<Vec<_>>>()?;
	Some((directory_mode.to_owned(), projects))
}

fn launch_option_list(value: &Value, max_options: usize) -> Option<Vec<String>> {
	let values = value.as_array()?;
	if values.len() > max_options {
		return None;
	}
	let mut seen = HashSet::new();
	values
		.iter()
		.map(|value| {
			let value = value.as_str()?;
			if value.is_empty() || !valid_text(value, 512) || !seen.insert(value.to_owned()) {
				return None;
			}
			Some(value.to_owned())
		})
		.collect()
}

fn valid_project_id(value: &str) -> bool {
	valid_identifier(value) && !value.contains(['/', '\\']) && !value.starts_with('.')
}

fn validate_launch_request_frame(frame: &Value) -> bool {
	let Some(object) = frame.as_object() else {
		return false;
	};
	let project_id = frame.get("projectId").and_then(Value::as_str);
	let directory_id = frame.get("directoryId").and_then(Value::as_str);
	has_only_fields(object, &[
		"v",
		"type",
		"id",
		"computerId",
		"projectId",
		"directoryId",
		"model",
		"effort",
	]) && frame.get("v").and_then(Value::as_u64) == Some(1)
		&& frame.get("type").and_then(Value::as_str) == Some("launch_request")
		&& frame
			.get("id")
			.and_then(Value::as_str)
			.is_some_and(valid_identifier)
		&& frame
			.get("computerId")
			.and_then(Value::as_str)
			.is_some_and(valid_identifier)
		&& project_id.is_some() != directory_id.is_some()
		&& project_id.is_none_or(valid_project_id)
		&& directory_id.is_none_or(valid_project_id)
		&& frame.get("model").is_none_or(|model| {
			model
				.as_str()
				.is_some_and(|model| !model.is_empty() && valid_text(model, 512))
		})
		&& frame.get("effort").is_none_or(|effort| {
			effort
				.as_str()
				.is_some_and(|effort| !effort.is_empty() && valid_text(effort, 512))
		})
}

fn validate_launch_directory_request_frame(frame: &Value) -> bool {
	let Some(object) = frame.as_object() else {
		return false;
	};
	let action = frame.get("action").and_then(Value::as_str);
	let path = frame.get("path").and_then(Value::as_str);
	let name = frame.get("name").and_then(Value::as_str);
	has_only_fields(object, &["v", "type", "id", "computerId", "action", "path", "name", "offset"])
		&& frame.get("v").and_then(Value::as_u64) == Some(1)
		&& frame.get("type").and_then(Value::as_str) == Some("launch_directory_request")
		&& frame
			.get("id")
			.and_then(Value::as_str)
			.is_some_and(valid_identifier)
		&& frame
			.get("computerId")
			.and_then(Value::as_str)
			.is_some_and(valid_identifier)
		&& matches!(action, Some("list" | "mkdir" | "select"))
		&& frame
			.get("path")
			.is_none_or(|value| value.as_str().is_some_and(valid_absolute_directory_path))
		&& frame
			.get("name")
			.is_none_or(|value| value.as_str().is_some_and(valid_directory_name))
		&& frame.get("offset").is_none_or(|value| {
			value
				.as_u64()
				.is_some_and(|offset| offset <= MAX_SAFE_INTEGER)
				&& action == Some("list")
		})
		&& path.is_none_or(valid_absolute_directory_path)
		&& match action {
			Some("list") => name.is_none(),
			Some("mkdir") => {
				path.is_some_and(valid_absolute_directory_path)
					&& name.is_some_and(valid_directory_name)
			},
			Some("select") => path.is_some_and(valid_absolute_directory_path) && name.is_none(),
			_ => false,
		}
}

fn validate_launch_directory_result_frame(frame: &Value) -> bool {
	let Some(object) = frame.as_object() else {
		return false;
	};
	if serde_json::to_vec(frame).map_or(true, |bytes| bytes.len() > 512 * 1024)
		|| !has_only_fields(object, &[
			"v",
			"type",
			"requestId",
			"computerId",
			"action",
			"state",
			"path",
			"entries",
			"offset",
			"hasMore",
			"startingDirectories",
			"directoryId",
			"models",
			"effortsByModel",
			"message",
		])
		|| frame.get("v").and_then(Value::as_u64) != Some(1)
		|| frame.get("type").and_then(Value::as_str) != Some("launch_directory_result")
		|| !frame
			.get("requestId")
			.and_then(Value::as_str)
			.is_some_and(valid_identifier)
		|| !frame
			.get("computerId")
			.and_then(Value::as_str)
			.is_some_and(valid_identifier)
	{
		return false;
	}
	let Some(action) = frame.get("action").and_then(Value::as_str) else {
		return false;
	};
	let Some(state) = frame.get("state").and_then(Value::as_str) else {
		return false;
	};
	if !matches!(action, "list" | "mkdir" | "select") {
		return false;
	}
	let valid_starting_directories = frame.get("startingDirectories").is_none_or(|value| {
		value.as_array().is_some_and(|directories| {
			!directories.is_empty()
				&& directories.len() <= MAX_LAUNCH_PROJECTS
				&& directories.iter().all(|directory| {
					directory
						.as_str()
						.is_some_and(valid_absolute_directory_path)
				})
		})
	});
	if state != "ok" {
		return matches!(state, "rejected" | "expired")
			&& frame
				.get("message")
				.and_then(Value::as_str)
				.is_some_and(|message| valid_text(message, 1024))
			&& frame.get("path").is_none()
			&& frame.get("entries").is_none()
			&& frame.get("offset").is_none()
			&& frame.get("hasMore").is_none()
			&& frame.get("directoryId").is_none()
			&& frame.get("models").is_none()
			&& frame.get("effortsByModel").is_none()
			&& (frame.get("startingDirectories").is_none() || action == "list")
			&& valid_starting_directories;
	}
	if !frame
		.get("path")
		.and_then(Value::as_str)
		.is_some_and(valid_absolute_directory_path)
		|| frame.get("message").is_some()
	{
		return false;
	}
	match action {
		"list" => {
			frame
				.get("entries")
				.and_then(Value::as_array)
				.is_some_and(|entries| {
					entries.len() <= MAX_LAUNCH_DIRECTORY_PAGE
						&& entries.iter().all(|entry| {
							let Some(entry) = entry.as_object() else {
								return false;
							};
							has_only_fields(entry, &["name", "path", "isDirectory"])
								&& entry
									.get("name")
									.and_then(Value::as_str)
									.is_some_and(valid_directory_name)
								&& entry
									.get("path")
									.and_then(Value::as_str)
									.is_some_and(valid_absolute_directory_path)
								&& entry.get("isDirectory").and_then(Value::as_bool) == Some(true)
						})
				})
				&& frame
					.get("offset")
					.and_then(Value::as_u64)
					.is_some_and(|offset| offset <= MAX_SAFE_INTEGER)
				&& frame.get("hasMore").and_then(Value::as_bool).is_some()
				&& frame.get("directoryId").is_none()
				&& frame.get("models").is_none()
				&& frame.get("effortsByModel").is_none()
				&& valid_starting_directories
		},
		"mkdir" => {
			frame.get("entries").is_none()
				&& frame.get("offset").is_none()
				&& frame.get("hasMore").is_none()
				&& frame.get("startingDirectories").is_none()
				&& frame.get("directoryId").is_none()
				&& frame.get("models").is_none()
				&& frame.get("effortsByModel").is_none()
		},
		"select" => {
			let Some(directory_id) = frame.get("directoryId").and_then(Value::as_str) else {
				return false;
			};
			let Some(models) = frame
				.get("models")
				.and_then(|value| launch_option_list(value, MAX_LAUNCH_MODELS))
			else {
				return false;
			};
			let Some(efforts) = frame.get("effortsByModel").and_then(Value::as_object) else {
				return false;
			};
			valid_project_id(directory_id)
				&& efforts.len() <= models.len()
				&& efforts.iter().all(|(model, values)| {
					models.iter().any(|known| known == model)
						&& launch_option_list(values, MAX_LAUNCH_EFFORTS).is_some()
				})
				&& frame.get("entries").is_none()
				&& frame.get("offset").is_none()
				&& frame.get("hasMore").is_none()
				&& frame.get("startingDirectories").is_none()
		},
		_ => false,
	}
}

fn valid_absolute_directory_path(value: &str) -> bool {
	!value.is_empty()
		&& value.len() <= 4096
		&& valid_text(value, 4096)
		&& Path::new(value).is_absolute()
}

fn valid_directory_name(value: &str) -> bool {
	!value.is_empty()
		&& value.len() <= 255
		&& value != "."
		&& value != ".."
		&& !value.contains('/')
		&& valid_text(value, 255)
}

fn validate_launch_decision_frame(frame: &Value) -> bool {
	let Some(object) = frame.as_object() else {
		return false;
	};
	has_only_fields(object, &["v", "type", "id", "requestId", "decision"])
		&& frame.get("v").and_then(Value::as_u64) == Some(1)
		&& frame.get("type").and_then(Value::as_str) == Some("launch_decide")
		&& message_id(frame).is_some()
		&& frame
			.get("requestId")
			.and_then(Value::as_str)
			.is_some_and(valid_identifier)
		&& matches!(frame.get("decision").and_then(Value::as_str), Some("allow" | "deny"))
}

fn validate_launch_check_frame(frame: &Value) -> bool {
	let Some(object) = frame.as_object() else {
		return false;
	};
	has_only_fields(object, &["v", "type", "id", "requestId"])
		&& frame.get("v").and_then(Value::as_u64) == Some(1)
		&& frame.get("type").and_then(Value::as_str) == Some("launch_check")
		&& frame
			.get("id")
			.and_then(Value::as_str)
			.is_some_and(valid_identifier)
		&& frame
			.get("requestId")
			.and_then(Value::as_str)
			.is_some_and(valid_identifier)
}

fn validate_launch_notify_frame(frame: &Value) -> bool {
	let Some(object) = frame.as_object() else {
		return false;
	};
	has_only_fields(object, &[
		"v",
		"type",
		"id",
		"requestId",
		"recipient",
		"projectId",
		"model",
		"effort",
		"expiresAt",
	]) && frame.get("v").and_then(Value::as_u64) == Some(1)
		&& frame.get("type").and_then(Value::as_str) == Some("launch_notify")
		&& frame
			.get("requestId")
			.and_then(Value::as_str)
			.is_some_and(valid_identifier)
		&& frame.get("recipient").and_then(Value::as_str) == Some("owner")
		&& frame
			.get("projectId")
			.and_then(Value::as_str)
			.is_some_and(valid_project_id)
		&& frame.get("model").is_none_or(|model| {
			model
				.as_str()
				.is_some_and(|model| !model.is_empty() && valid_text(model, 512))
		})
		&& frame.get("effort").is_none_or(|effort| {
			effort
				.as_str()
				.is_some_and(|effort| !effort.is_empty() && valid_text(effort, 512))
		})
		&& frame
			.get("expiresAt")
			.and_then(Value::as_i64)
			.is_some_and(|expires_at| expires_at > 0)
		&& frame
			.get("id")
			.is_none_or(|id| message_id(&json!({"id":id})).is_some())
}

fn validate_launch_result_frame(frame: &Value) -> bool {
	let Some(object) = frame.as_object() else {
		return false;
	};
	let Some(state) = frame.get("state").and_then(Value::as_str) else {
		return false;
	};
	let session_id = frame.get("sessionId");
	let instance_id = frame.get("instanceId");
	let message = frame.get("message");
	let project_id = frame.get("projectId").and_then(Value::as_str);
	let directory_id = frame.get("directoryId").and_then(Value::as_str);
	has_only_fields(object, &[
		"v",
		"type",
		"requestId",
		"state",
		"sessionId",
		"instanceId",
		"message",
		"projectId",
		"directoryId",
		"model",
		"effort",
	]) && frame.get("v").and_then(Value::as_u64) == Some(1)
		&& frame.get("type").and_then(Value::as_str) == Some("launch_result")
		&& frame
			.get("requestId")
			.and_then(Value::as_str)
			.is_some_and(valid_identifier)
		&& matches!(state, "started" | "denied" | "expired" | "cancelled" | "rejected")
		&& project_id.is_some() != directory_id.is_some()
		&& project_id.is_none_or(valid_project_id)
		&& directory_id.is_none_or(valid_project_id)
		&& frame.get("model").is_none_or(|model| {
			model
				.as_str()
				.is_some_and(|model| !model.is_empty() && valid_text(model, 512))
		})
		&& frame.get("effort").is_none_or(|effort| {
			effort
				.as_str()
				.is_some_and(|effort| !effort.is_empty() && valid_text(effort, 512))
		})
		&& if state == "started" {
			session_id
				.and_then(Value::as_str)
				.is_some_and(valid_identifier)
				&& instance_id
					.and_then(Value::as_str)
					.is_some_and(valid_identifier)
		} else {
			session_id.is_none() && instance_id.is_none()
		}
		&& message.is_none_or(|message| {
			message
				.as_str()
				.is_some_and(|message| valid_text(message, 1024))
		})
}

fn validate_action_payload(payload: &Value) -> bool {
	let Some(action) = payload.get("action").and_then(Value::as_object) else {
		return false;
	};
	match action.get("kind").and_then(Value::as_str) {
		Some("send" | "steer" | "queue") => {
			if action
				.get("text")
				.and_then(Value::as_str)
				.is_none_or(|text| text.len() > MAX_FRAME_BYTES)
			{
				return false;
			}
			let Some(images) = validate_transfer_references(action, "images") else {
				return false;
			};
			let Some(files) = validate_transfer_references(action, "files") else {
				return false;
			};
			images + files <= MAX_TRANSFER_REFERENCES
		},
		Some("interrupt" | "new_session") => true,
		Some("close_instance") => has_only_fields(action, &["kind"]),
		Some("ask") => {
			action.get("askId").and_then(Value::as_str).is_some()
				&& action.get("answers").is_some_and(Value::is_object)
		},
		Some("btw") => match action.get("operation").and_then(Value::as_str) {
			Some("history") => has_only_fields(action, &["kind", "operation"]),
			Some("ask") => {
				has_only_fields(action, &["kind", "operation", "operationId", "question", "images"])
					&& action
						.get("operationId")
						.and_then(Value::as_str)
						.is_some_and(valid_identifier)
					&& action
						.get("question")
						.and_then(Value::as_str)
						.is_some_and(|question| question.len() <= MAX_BTW_QUESTION_BYTES)
					&& validate_btw_image_refs(action)
			},
			Some("follow_up") => {
				has_only_fields(action, &[
					"kind",
					"operation",
					"operationId",
					"topicId",
					"question",
					"images",
				]) && action
					.get("operationId")
					.and_then(Value::as_str)
					.is_some_and(valid_identifier)
					&& action
						.get("topicId")
						.and_then(Value::as_str)
						.is_some_and(valid_identifier)
					&& action
						.get("question")
						.and_then(Value::as_str)
						.is_some_and(|question| question.len() <= MAX_BTW_QUESTION_BYTES)
					&& validate_btw_image_refs(action)
			},
			Some("cancel") => {
				has_only_fields(action, &["kind", "operation", "operationId", "topicId"])
					&& action
						.get("operationId")
						.and_then(Value::as_str)
						.is_some_and(valid_identifier)
					&& action
						.get("topicId")
						.and_then(Value::as_str)
						.is_some_and(valid_identifier)
			},
			_ => false,
		},
		Some("compact") => {
			action
				.get("operationId")
				.and_then(Value::as_str)
				.is_some_and(valid_identifier)
				&& action
					.get("mode")
					.is_none_or(|mode| mode.as_str().is_some_and(|mode| mode.len() <= 512))
				&& action.get("focus").is_none_or(|focus| {
					focus
						.as_str()
						.is_some_and(|focus| focus.len() <= MAX_FRAME_BYTES)
				})
		},
		Some("rewind") => {
			action
				.get("operationId")
				.and_then(Value::as_str)
				.is_some_and(valid_identifier)
				&& match action.get("operation").and_then(Value::as_str) {
					Some("tree") => action
						.get("before")
						.is_none_or(|before| before.as_str().is_some_and(valid_identifier)),
					Some("select") => {
						action
							.get("pointId")
							.and_then(Value::as_str)
							.is_some_and(valid_identifier)
							&& action
								.get("blockId")
								.is_none_or(|block_id| block_id.as_str().is_some_and(valid_identifier))
							&& action.get("confirmed") == Some(&Value::Bool(true))
							&& action
								.get("summarize")
								.is_none_or(|summarize| summarize.is_boolean())
					},
					_ => false,
				}
		},
		Some("model") => action
			.get("model")
			.and_then(Value::as_str)
			.is_some_and(|model| model.len() <= 512),
		Some("effort") => action
			.get("effort")
			.and_then(Value::as_str)
			.is_some_and(|effort| effort.len() <= 128),
		Some("goal") => match action.get("op").and_then(Value::as_str) {
			Some("set") => {
				has_only_fields(action, &["kind", "op", "objective"])
					&& action
						.get("objective")
						.and_then(Value::as_str)
						.is_some_and(valid_goal_objective)
			},
			Some("pause" | "resume") => has_only_fields(action, &["kind", "op"]),
			Some("drop") => {
				has_only_fields(action, &["kind", "op", "confirmed"])
					&& action.get("confirmed") == Some(&Value::Bool(true))
			},
			_ => false,
		},
		Some("set_imagine") => {
			has_only_fields(action, &["kind", "enabled"])
				&& action.get("enabled").is_some_and(Value::is_boolean)
		},
		Some("global_fast") => action.get("enabled").is_none_or(Value::is_boolean),
		Some("prompt_preset") => action
			.get("preset")
			.and_then(Value::as_str)
			.is_some_and(|preset| !preset.is_empty() && preset.len() <= 256),
		_ => false,
	}
}

fn validate_transfer_references(
	action: &serde_json::Map<String, Value>,
	field: &str,
) -> Option<usize> {
	let Some(references) = action.get(field) else {
		return Some(0);
	};
	let references = references.as_array()?;
	references
		.iter()
		.all(|reference| {
			reference.as_object().is_some_and(|reference| {
				reference.len() == 1
					&& reference
						.get("transferId")
						.and_then(Value::as_str)
						.is_some_and(valid_identifier)
			})
		})
		.then_some(references.len())
}

fn has_only_fields(object: &serde_json::Map<String, Value>, fields: &[&str]) -> bool {
	object.keys().all(|field| fields.contains(&field.as_str()))
}

fn validate_btw_image_refs(action: &serde_json::Map<String, Value>) -> bool {
	let Some(images) = action.get("images") else {
		return true;
	};
	let Some(images) = images.as_array() else {
		return false;
	};
	images.len() <= MAX_BTW_IMAGE_REFERENCES
		&& images.iter().all(|image| {
			let Some(image) = image.as_object() else {
				return false;
			};
			image.len() == 1
				&& image
					.get("transferId")
					.and_then(Value::as_str)
					.is_some_and(valid_identifier)
		})
}

fn quota_reset_reply_matches(payload: &Value, operation: Option<&str>) -> bool {
	let Some(object) = payload.as_object() else {
		return false;
	};
	match operation {
		Some("list") => {
			let Some(options) = payload.get("options").and_then(Value::as_array) else {
				return false;
			};
			has_only_fields(object, &["type", "id", "instanceId", "action", "options"])
				&& options.len() <= 128
				&& options.iter().all(|option| {
					let Some(option) = option.as_object() else {
						return false;
					};
					has_only_fields(option, &[
						"selectionId",
						"provider",
						"providerLabel",
						"label",
						"availableCount",
						"redeemableCount",
						"active",
						"expiresAt",
						"error",
						"unavailableReason",
					]) && option
						.get("provider")
						.and_then(Value::as_str)
						.is_some_and(|value| valid_text(value, 64))
						&& option
							.get("providerLabel")
							.and_then(Value::as_str)
							.is_some_and(|value| valid_text(value, 64))
						&& option
							.get("label")
							.and_then(Value::as_str)
							.is_some_and(|value| valid_text(value, 256))
						&& option
							.get("availableCount")
							.and_then(Value::as_u64)
							.is_some_and(|value| value <= 1_000_000)
						&& option
							.get("redeemableCount")
							.and_then(Value::as_u64)
							.is_some_and(|value| value <= 1_000_000)
						&& option.get("active").is_some_and(Value::is_boolean)
						&& option
							.get("selectionId")
							.is_none_or(|value| value.as_str().is_some_and(valid_identifier))
						&& option
							.get("expiresAt")
							.is_none_or(|value| value.as_u64().is_some())
						&& option
							.get("error")
							.is_none_or(|value| value.as_str().is_some_and(|text| valid_text(text, 256)))
						&& option
							.get("unavailableReason")
							.is_none_or(|value| value.as_str().is_some_and(|text| valid_text(text, 256)))
				})
		},
		Some("redeem") => {
			has_only_fields(object, &["type", "id", "instanceId", "action", "ok", "code"])
				&& payload.get("ok").is_some_and(Value::is_boolean)
				&& payload
					.get("code")
					.and_then(Value::as_str)
					.is_some_and(valid_identifier)
		},
		_ => false,
	}
}

fn validate_routed_request(payload: &Value) -> bool {
	match payload.get("type").and_then(Value::as_str) {
		Some("action") => validate_action_payload(payload),
		Some("attachment") => {
			payload
				.get("attachmentId")
				.and_then(Value::as_str)
				.is_some_and(valid_identifier)
				&& payload
					.get("offset")
					.and_then(Value::as_u64)
					.is_some_and(valid_chunk_offset)
		},
		Some("file_download") => {
			let Some(object) = payload.as_object() else {
				return false;
			};
			has_only_fields(object, &["type", "id", "sessionId", "path", "offset"])
				&& payload
					.get("sessionId")
					.and_then(Value::as_str)
					.is_some_and(|session_id| !session_id.is_empty() && valid_text(session_id, 256))
				&& payload
					.get("path")
					.and_then(Value::as_str)
					.is_some_and(|path| {
						!path.is_empty() && valid_text(path, MAX_PROJECT_FILE_PATH_BYTES)
					})
				&& payload
					.get("offset")
					.and_then(Value::as_u64)
					.is_some_and(valid_chunk_offset)
		},
		Some("file_begin") => {
			let Some(object) = payload.as_object() else {
				return false;
			};
			has_only_fields(object, &["type", "id", "sessionId", "mime", "name", "size"])
				&& payload
					.get("sessionId")
					.and_then(Value::as_str)
					.is_some_and(|session_id| !session_id.is_empty() && valid_text(session_id, 256))
				&& payload
					.get("mime")
					.and_then(Value::as_str)
					.is_some_and(valid_file_mime)
				&& payload
					.get("name")
					.and_then(Value::as_str)
					.is_some_and(valid_file_name)
				&& payload
					.get("size")
					.and_then(Value::as_u64)
					.is_some_and(|size| (0..=MAX_FILE_BYTES).contains(&size) && size <= MAX_SAFE_INTEGER)
		},
		Some("file_chunk") => {
			let Some(object) = payload.as_object() else {
				return false;
			};
			has_only_fields(object, &["type", "id", "sessionId", "transferId", "offset", "data"])
				&& payload
					.get("sessionId")
					.and_then(Value::as_str)
					.is_some_and(|session_id| !session_id.is_empty() && valid_text(session_id, 256))
				&& payload
					.get("transferId")
					.and_then(Value::as_str)
					.is_some_and(valid_identifier)
				&& payload
					.get("offset")
					.and_then(Value::as_u64)
					.is_some_and(valid_chunk_offset)
				&& payload
					.get("data")
					.and_then(Value::as_str)
					.is_some_and(valid_chunk_data)
		},
		Some("file_cancel") => {
			let Some(object) = payload.as_object() else {
				return false;
			};
			has_only_fields(object, &["type", "id", "sessionId", "transferId"])
				&& payload
					.get("sessionId")
					.and_then(Value::as_str)
					.is_some_and(|session_id| !session_id.is_empty() && valid_text(session_id, 256))
				&& payload
					.get("transferId")
					.and_then(Value::as_str)
					.is_some_and(valid_identifier)
		},
		Some("image_begin") => {
			payload
				.get("mime")
				.and_then(Value::as_str)
				.is_some_and(valid_mime)
				&& payload
					.get("size")
					.and_then(Value::as_u64)
					.is_some_and(|size| {
						(1..=MAX_IMAGE_BYTES).contains(&size) && size <= MAX_SAFE_INTEGER
					})
				&& payload
					.get("name")
					.is_none_or(|name| name.as_str().is_some_and(valid_image_name))
		},
		Some("image_chunk") => {
			payload
				.get("transferId")
				.and_then(Value::as_str)
				.is_some_and(valid_identifier)
				&& payload
					.get("offset")
					.and_then(Value::as_u64)
					.is_some_and(valid_chunk_offset)
				&& payload
					.get("data")
					.and_then(Value::as_str)
					.is_some_and(valid_image_chunk)
		},
		Some("image_cancel") => payload
			.get("transferId")
			.and_then(Value::as_str)
			.is_some_and(valid_identifier),
		Some("block_text") => {
			let Some(object) = payload.as_object() else {
				return false;
			};
			let Some(offset) = payload.get("offset").and_then(Value::as_u64) else {
				return false;
			};
			let Some(limit) = payload.get("limit").and_then(Value::as_u64) else {
				return false;
			};
			has_only_fields(object, &[
				"type",
				"id",
				"sessionId",
				"blockId",
				"field",
				"offset",
				"limit",
				"branchRevision",
			]) && payload
				.get("blockId")
				.and_then(Value::as_str)
				.is_some_and(|block_id| !block_id.is_empty() && valid_text(block_id, 512))
				&& matches!(payload.get("field").and_then(Value::as_str), Some("text" | "editableText"))
				&& offset <= MAX_SAFE_INTEGER
				&& (1..=MAX_BLOCK_TEXT_CHUNK_BYTES).contains(&limit)
				&& payload.get("branchRevision").is_none_or(|revision| {
					revision
						.as_u64()
						.is_some_and(|value| value <= MAX_SAFE_INTEGER)
				})
		},
		Some("control_open") => {
			let Some(object) = payload.as_object() else {
				return false;
			};
			has_only_fields(object, &["type", "id", "sessionId", "open"])
				&& payload
					.get("sessionId")
					.and_then(Value::as_str)
					.is_some_and(|session_id| !session_id.is_empty() && valid_text(session_id, 512))
				&& payload.get("open").is_some_and(Value::is_boolean)
		},
		Some("report") => validate_report_request(payload),
		Some("project_files") => validate_project_files_request(payload),
		Some("resume_sessions") => validate_resume_sessions_request(payload),
		Some("resume_session") => validate_resume_session_request(payload),
		Some("quota_reset") => validate_quota_reset_request(payload),
		_ => true,
	}
}

fn valid_project_file_path(path: &str) -> bool {
	path.len() <= MAX_PROJECT_FILE_PATH_BYTES
		&& !path.starts_with('/')
		&& !path.contains('\\')
		&& !path.chars().any(char::is_control)
		&& (path.is_empty()
			|| path
				.split('/')
				.all(|segment| !segment.is_empty() && segment != "."))
}

fn valid_project_file_cursor(cursor: &str) -> bool {
	!cursor.is_empty()
		&& cursor.chars().count() <= MAX_PROJECT_FILE_CURSOR_CHARS
		&& !cursor.chars().any(char::is_control)
}

fn valid_project_file_name(name: &str) -> bool {
	!name.is_empty()
		&& name.len() <= MAX_PROJECT_FILE_NAME_BYTES
		&& !name.chars().any(char::is_control)
		&& !name.contains(['/', '\\'])
		&& !matches!(name, "." | "..")
}

fn validate_project_files_request(payload: &Value) -> bool {
	let Some(object) = payload.as_object() else {
		return false;
	};
	payload.get("type").and_then(Value::as_str) == Some("project_files")
		&& has_only_fields(object, &["type", "id", "sessionId", "path", "cursor"])
		&& payload
			.get("path")
			.and_then(Value::as_str)
			.is_some_and(valid_project_file_path)
		&& payload
			.get("cursor")
			.is_none_or(|cursor| cursor.as_str().is_some_and(valid_project_file_cursor))
}

fn validate_project_files_result(payload: &Value) -> bool {
	let Some(object) = payload.as_object() else {
		return false;
	};
	let Some(entries) = payload.get("entries").and_then(Value::as_array) else {
		return false;
	};
	payload.get("type").and_then(Value::as_str) == Some("project_files_result")
		&& has_only_fields(object, &["type", "id", "sessionId", "path", "entries", "nextCursor"])
		&& payload
			.get("sessionId")
			.and_then(Value::as_str)
			.is_some_and(|session_id| !session_id.is_empty() && valid_text(session_id, 256))
		&& payload
			.get("path")
			.and_then(Value::as_str)
			.is_some_and(valid_project_file_path)
		&& entries.len() <= MAX_PROJECT_FILES_PAGE
		&& entries
			.iter()
			.filter(|entry| entry.get("name").and_then(Value::as_str) == Some(".."))
			.count()
			<= 1
		&& entries.iter().all(|entry| {
			let Some(entry) = entry.as_object() else {
				return false;
			};
			let Some(name) = entry.get("name").and_then(Value::as_str) else {
				return false;
			};
			let Some(directory) = entry.get("directory").and_then(Value::as_bool) else {
				return false;
			};
			has_only_fields(entry, &["name", "directory"])
				&& (if name == ".." {
					directory
				} else {
					valid_project_file_name(name)
				})
		})
		&& payload
			.get("nextCursor")
			.is_none_or(|cursor| cursor.as_str().is_some_and(valid_project_file_cursor))
}

fn validate_resume_sessions_request(payload: &Value) -> bool {
	let Some(object) = payload.as_object() else {
		return false;
	};
	has_only_fields(object, &["type", "id", "sessionId", "cursor"])
		&& payload.get("type").and_then(Value::as_str) == Some("resume_sessions")
		&& payload
			.get("sessionId")
			.and_then(Value::as_str)
			.is_some_and(|session_id| !session_id.is_empty() && valid_text(session_id, 256))
		&& payload.get("cursor").is_none_or(|cursor| {
			cursor.as_str().is_some_and(|value| {
				!value.is_empty()
					&& value.len() <= 16
					&& value.bytes().all(|byte| byte.is_ascii_digit())
					&& value
						.parse::<u64>()
						.is_ok_and(|offset| offset <= MAX_SAFE_INTEGER)
			})
		})
}

fn validate_resume_session_request(payload: &Value) -> bool {
	let Some(object) = payload.as_object() else {
		return false;
	};
	has_only_fields(object, &["type", "id", "sessionId", "targetSessionId"])
		&& payload.get("type").and_then(Value::as_str) == Some("resume_session")
		&& payload
			.get("sessionId")
			.and_then(Value::as_str)
			.is_some_and(|session_id| !session_id.is_empty() && valid_text(session_id, 256))
		&& payload
			.get("targetSessionId")
			.and_then(Value::as_str)
			.is_some_and(|session_id| !session_id.is_empty() && valid_text(session_id, 256))
}

fn validate_resume_sessions_result(payload: &Value) -> bool {
	let Some(object) = payload.as_object() else {
		return false;
	};
	let Some(sessions) = payload.get("sessions").and_then(Value::as_array) else {
		return false;
	};
	payload.get("type").and_then(Value::as_str) == Some("resume_sessions")
		&& has_only_fields(object, &["type", "id", "sessionId", "sessions", "nextCursor"])
		&& payload
			.get("sessionId")
			.and_then(Value::as_str)
			.is_some_and(|session_id| !session_id.is_empty() && valid_text(session_id, 256))
		&& sessions.len() <= 100
		&& sessions.iter().all(|session| {
			let Some(session) = session.as_object() else {
				return false;
			};
			has_only_fields(session, &["id", "modifiedAt", "title", "preview"])
				&& session
					.get("id")
					.and_then(Value::as_str)
					.is_some_and(|id| !id.is_empty() && valid_text(id, 256))
				&& session
					.get("modifiedAt")
					.and_then(Value::as_u64)
					.is_some_and(|modified_at| (1..=MAX_SAFE_INTEGER).contains(&modified_at))
				&& session
					.get("title")
					.and_then(Value::as_str)
					.is_some_and(|title| valid_text(title, 512))
				&& session
					.get("preview")
					.and_then(Value::as_str)
					.is_some_and(|preview| valid_text(preview, 512))
		})
		&& payload.get("nextCursor").is_none_or(|cursor| {
			cursor.as_str().is_some_and(|value| {
				!value.is_empty()
					&& value.len() <= 16
					&& value.bytes().all(|byte| byte.is_ascii_digit())
					&& value
						.parse::<u64>()
						.is_ok_and(|offset| offset <= MAX_SAFE_INTEGER)
			})
		})
}

fn validate_quota_reset_request(payload: &Value) -> bool {
	let Some(object) = payload.as_object() else {
		return false;
	};
	let Some(action) = payload.get("action").and_then(Value::as_str) else {
		return false;
	};
	let fields: &[&str] = match action {
		"list" => &["type", "id", "computerId", "instanceId", "action"],
		"redeem" => &["type", "id", "computerId", "instanceId", "action", "selectionId"],
		_ => return false,
	};
	has_only_fields(object, fields)
		&& payload
			.get("id")
			.and_then(Value::as_str)
			.is_some_and(valid_identifier)
		&& payload
			.get("computerId")
			.and_then(Value::as_str)
			.is_some_and(|value| !value.is_empty() && value.len() <= 128)
		&& payload
			.get("instanceId")
			.and_then(Value::as_str)
			.is_some_and(|value| !value.is_empty() && value.len() <= 128)
		&& (action != "redeem"
			|| payload
				.get("selectionId")
				.and_then(Value::as_str)
				.is_some_and(valid_identifier))
}

fn validate_response_payload(payload: &Value) -> bool {
	match payload.get("type").and_then(Value::as_str) {
		Some("attachment_chunk") => {
			let Some(data) = payload.get("data").and_then(Value::as_str) else {
				return false;
			};
			let Some(size) = payload.get("size").and_then(Value::as_u64) else {
				return false;
			};
			let Some(offset) = payload.get("offset").and_then(Value::as_u64) else {
				return false;
			};
			let Some(decoded_size) = decode_chunk(data).map(|bytes| bytes.len()) else {
				return false;
			};
			payload
				.get("attachmentId")
				.and_then(Value::as_str)
				.is_some_and(valid_identifier)
				&& payload
					.get("mime")
					.and_then(Value::as_str)
					.is_some_and(valid_mime)
				&& (1..=MAX_IMAGE_BYTES).contains(&size)
				&& offset <= MAX_SAFE_INTEGER
				&& offset.is_multiple_of(MAX_IMAGE_CHUNK_BYTES as u64)
				&& offset < size
				&& decoded_size == MAX_IMAGE_CHUNK_BYTES.min((size - offset) as usize)
		},
		Some("file_download_chunk") => {
			let Some(object) = payload.as_object() else {
				return false;
			};
			let Some(data) = payload.get("data").and_then(Value::as_str) else {
				return false;
			};
			let Some(size) = payload.get("size").and_then(Value::as_u64) else {
				return false;
			};
			let Some(offset) = payload.get("offset").and_then(Value::as_u64) else {
				return false;
			};
			let Some(decoded_size) = decode_chunk(data).map(|bytes| bytes.len()) else {
				return false;
			};
			has_only_fields(object, &[
				"type",
				"id",
				"sessionId",
				"path",
				"name",
				"mime",
				"size",
				"offset",
				"version",
				"data",
			]) && payload
				.get("sessionId")
				.and_then(Value::as_str)
				.is_some_and(|session_id| !session_id.is_empty() && valid_text(session_id, 256))
				&& payload
					.get("path")
					.and_then(Value::as_str)
					.is_some_and(|path| {
						!path.is_empty() && valid_text(path, MAX_PROJECT_FILE_PATH_BYTES)
					})
				&& payload
					.get("name")
					.and_then(Value::as_str)
					.is_some_and(valid_file_name)
				&& payload
					.get("mime")
					.and_then(Value::as_str)
					.is_some_and(valid_file_mime)
				&& payload
					.get("version")
					.and_then(Value::as_str)
					.is_some_and(|version| !version.is_empty() && valid_text(version, 256))
				&& size <= MAX_FILE_BYTES
				&& offset <= MAX_SAFE_INTEGER
				&& offset.is_multiple_of(MAX_IMAGE_CHUNK_BYTES as u64)
				&& (if size == 0 {
					offset == 0 && decoded_size == 0
				} else {
					offset < size && decoded_size == MAX_IMAGE_CHUNK_BYTES.min((size - offset) as usize)
				})
		},
		Some("file_upload") => {
			let Some(object) = payload.as_object() else {
				return false;
			};
			has_only_fields(object, &["type", "id", "sessionId", "transferId", "nextOffset"])
				&& payload
					.get("sessionId")
					.and_then(Value::as_str)
					.is_some_and(|session_id| !session_id.is_empty() && valid_text(session_id, 256))
				&& payload
					.get("transferId")
					.and_then(Value::as_str)
					.is_some_and(valid_identifier)
				&& payload
					.get("nextOffset")
					.and_then(Value::as_u64)
					.is_some_and(|offset| offset <= MAX_FILE_BYTES)
		},
		Some("image_upload") => {
			payload
				.get("transferId")
				.and_then(Value::as_str)
				.is_some_and(valid_identifier)
				&& payload
					.get("nextOffset")
					.and_then(Value::as_u64)
					.is_some_and(|offset| offset <= MAX_IMAGE_BYTES)
		},
		Some("block_text") => {
			let Some(object) = payload.as_object() else {
				return false;
			};
			let Some(offset) = payload.get("offset").and_then(Value::as_u64) else {
				return false;
			};
			let Some(total_bytes) = payload.get("totalBytes").and_then(Value::as_u64) else {
				return false;
			};
			let Some(text) = payload.get("text").and_then(Value::as_str) else {
				return false;
			};
			has_only_fields(object, &[
				"type",
				"id",
				"sessionId",
				"blockId",
				"field",
				"offset",
				"totalBytes",
				"text",
			]) && payload
				.get("sessionId")
				.and_then(Value::as_str)
				.is_some_and(|session_id| !session_id.is_empty() && valid_text(session_id, 256))
				&& payload
					.get("blockId")
					.and_then(Value::as_str)
					.is_some_and(|block_id| !block_id.is_empty() && valid_text(block_id, 512))
				&& matches!(payload.get("field").and_then(Value::as_str), Some("text" | "editableText"))
				&& offset <= MAX_SAFE_INTEGER
				&& total_bytes <= MAX_SAFE_INTEGER
				&& offset <= total_bytes
				&& text.len() as u64 <= MAX_BLOCK_TEXT_CHUNK_BYTES
				&& text.len() as u64 <= total_bytes - offset
		},
		Some("report") => {
			payload.as_object().is_some_and(|object| {
				has_only_fields(object, &["type", "id", "instanceId", "report", "data"])
			}) && payload
				.get("id")
				.and_then(Value::as_str)
				.is_some_and(|id| Uuid::parse_str(id).is_ok())
				&& payload
					.get("instanceId")
					.and_then(Value::as_str)
					.is_some_and(valid_identifier)
				&& payload
					.get("report")
					.and_then(Value::as_str)
					.is_some_and(|report| matches!(report, "usage" | "dashboard" | "throughput"))
				&& payload.get("data").is_some_and(Value::is_object)
				&& payload.get("sessionId").is_none()
		},
		Some("project_files_result") => validate_project_files_result(payload),
		Some("resume_sessions") => validate_resume_sessions_result(payload),
		Some("snapshot" | "delta") => payload
			.as_object()
			.is_some_and(validate_session_status_fields),
		_ => true,
	}
}

fn validate_report_request(payload: &Value) -> bool {
	let Some(object) = payload.as_object() else {
		return false;
	};
	let Some(id) = payload.get("id").and_then(Value::as_str) else {
		return false;
	};
	has_only_fields(object, &[
		"type",
		"id",
		"computerId",
		"instanceId",
		"report",
		"range",
		"refresh",
	]) && Uuid::parse_str(id).is_ok()
		&& payload
			.get("computerId")
			.and_then(Value::as_str)
			.is_some_and(valid_identifier)
		&& payload
			.get("instanceId")
			.and_then(Value::as_str)
			.is_some_and(valid_identifier)
		&& report_range_is_valid(payload) == Some(true)
		&& report_refresh_is_valid(payload) == Some(true)
}

fn report_range_is_valid(payload: &Value) -> Option<bool> {
	match payload.get("report").and_then(Value::as_str)? {
		"usage" => Some(payload.get("range").is_none()),
		"dashboard" => Some(payload.get("range").is_none_or(|range| {
			range.as_str().is_some_and(|range| {
				matches!(range, "1h" | "24h" | "2d" | "3d" | "7d" | "30d" | "90d" | "all")
			})
		})),
		"throughput" => Some(payload.get("range").is_none()),
		_ => None,
	}
}

fn report_refresh_is_valid(payload: &Value) -> Option<bool> {
	match payload.get("report").and_then(Value::as_str)? {
		"usage" => Some(payload.get("refresh").is_none_or(Value::is_boolean)),
		"dashboard" => Some(payload.get("refresh").is_none()),
		"throughput" => Some(payload.get("refresh").is_none()),
		_ => None,
	}
}

fn valid_identifier(value: &str) -> bool {
	!value.is_empty() && value.len() <= 128 && !value.chars().any(char::is_control)
}

const fn can_view_instances(kind: DeviceKind) -> bool {
	matches!(kind, DeviceKind::Phone | DeviceKind::Desktop)
}

fn valid_text(value: &str, max_bytes: usize) -> bool {
	value.len() <= max_bytes && !value.chars().any(char::is_control)
}

fn valid_goal_objective(value: &str) -> bool {
	!value.trim().is_empty()
		&& value.len() <= 16 * 1024
		&& !value.chars().any(|character| {
			character == '\0' || (character.is_control() && !matches!(character, '\n' | '\r' | '\t'))
		})
}

fn valid_mime(value: &str) -> bool {
	value.starts_with("image/")
		&& value.len() <= 128
		&& !value
			.chars()
			.any(|character| character.is_control() || character.is_whitespace())
}

fn valid_file_mime(value: &str) -> bool {
	let Some((kind, subtype)) = value.split_once('/') else {
		return false;
	};
	value.len() <= 128
		&& !kind.is_empty()
		&& !subtype.is_empty()
		&& !subtype.contains('/')
		&& kind.bytes().all(valid_mime_token_byte)
		&& subtype.bytes().all(valid_mime_token_byte)
}

fn valid_mime_token_byte(byte: u8) -> bool {
	byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&byte)
}

fn valid_image_name(value: &str) -> bool {
	!value.is_empty() && value.len() <= 255 && !value.chars().any(char::is_control)
}

fn valid_file_name(value: &str) -> bool {
	!value.is_empty()
		&& value.len() <= 512
		&& !value.chars().any(char::is_control)
		&& !value.contains(['/', '\\'])
		&& !matches!(value, "." | "..")
}

const fn valid_chunk_offset(offset: u64) -> bool {
	offset < MAX_IMAGE_BYTES
		&& offset.is_multiple_of(MAX_IMAGE_CHUNK_BYTES as u64)
		&& offset <= MAX_SAFE_INTEGER
}

fn valid_image_chunk(value: &str) -> bool {
	valid_chunk_data(value)
}

fn valid_chunk_data(value: &str) -> bool {
	decode_chunk(value).is_some_and(|decoded| !decoded.is_empty())
}

fn decode_chunk(value: &str) -> Option<Vec<u8>> {
	if value.len() > MAX_IMAGE_CHUNK_BASE64_BYTES {
		return None;
	}
	use base64::Engine;
	let decoded = base64::engine::general_purpose::STANDARD
		.decode(value)
		.ok()?;
	(decoded.len() <= MAX_IMAGE_CHUNK_BYTES).then_some(decoded)
}

fn cap_history_limit(payload: &mut Value) {
	if let Some(limit) = payload.get("limit").and_then(Value::as_u64) {
		payload["limit"] = Value::from(limit.min(50));
	}
}

fn is_request_type(kind: &str) -> bool {
	matches!(
		kind,
		"report"
			| "quota_reset"
			| "subscribe"
			| "unsubscribe"
			| "history"
			| "block_text"
			| "attachment"
			| "file_download"
			| "file_begin"
			| "file_chunk"
			| "file_cancel"
			| "image_begin"
			| "image_chunk"
			| "image_cancel"
			| "control_request"
			| "control_open"
			| "control_decide"
			| "control_revoke"
			| "action"
			| "project_files"
			| "resume_sessions"
			| "resume_session"
	)
}

fn message_id(message: &Value) -> Option<Value> {
	message
		.get("id")
		.filter(|id| match id {
			Value::String(value) => !value.is_empty() && value.len() <= 128,
			Value::Number(number) => number.as_u64().is_some(),
			_ => false,
		})
		.cloned()
}

fn message_id_key(message: &Value) -> Option<String> {
	match message_id(message)? {
		Value::String(value) => Some(format!("s:{value}")),
		Value::Number(value) => Some(format!("n:{value}")),
		_ => None,
	}
}

fn instance_value(instance: &InstanceRecord) -> Value {
	json!({
		"instanceId":instance.instance_id,
		"computerId":instance.computer.computer_id,
		"computerLabel":instance.computer.label,
		"ownerId":instance.owner_id,
		"ownerName":instance.owner_name,
		"online":instance.online,
		"status":instance.status
	})
}

fn launcher_value(launcher: &LauncherRecord) -> Value {
	json!({
		"computerId":launcher.computer.computer_id,
		"label":launcher.computer.label,
		"ownerId":launcher.owner_id,
		"ownerName":launcher.owner_name,
		"directoryMode":launcher.directory_mode,
		"projects":launcher.projects.iter().map(|project| json!({
			"projectId":project.project_id,
			"label":project.label,
			"models":project.models,
			"effortsByModel":project.efforts_by_model
		})).collect::<Vec<_>>()
	})
}

fn launch_pending_value(pending: &PendingLaunch, include_requester: bool) -> Value {
	let mut value = json!({
		"v":1,
		"type":"launch_pending",
		"requestId":pending.request_id,
		"computerId":pending.computer_id,
		"expiresAt":pending.expires_at
	});
	if let Some(project_id) = &pending.project_id {
		value["projectId"] = Value::String(project_id.clone());
	}
	if let Some(directory_id) = &pending.directory_id {
		value["directoryId"] = Value::String(directory_id.clone());
	}
	if let Some(model) = &pending.model {
		value["model"] = Value::String(model.clone());
	}
	if let Some(effort) = &pending.effort {
		value["effort"] = Value::String(effort.clone());
	}
	if include_requester {
		value["requester"] = json!({
			"identityId":pending.requester_identity_id,
			"deviceId":pending.requester_device_id,
			"name":pending.requester_name
		});
	}
	value
}

fn actor_value(client: &Client, connection_id: &str) -> Value {
	json!({
		"connectionId":connection_id,
		"identityId":client.device.identity_id,
		"deviceId":client.device.device_id,
		"name":client.device.name
	})
}

fn ok_message(id: Option<&Value>) -> Value {
	let mut value = json!({"v":1,"type":"ok"});
	if let (Some(id), Some(object)) = (id, value.as_object_mut()) {
		object.insert("id".to_owned(), id.clone());
	}
	value
}

fn error_message(id: Option<&Value>, code: &str, message: &str) -> Value {
	let mut value = json!({"v":1,"type":"error","code":code,"message":message});
	if let (Some(id), Some(object)) = (id, value.as_object_mut()) {
		object.insert("id".to_owned(), id.clone());
	}
	value
}

fn send_error(outbound: &Outbound, id: Option<&Value>, code: &str, message: &str) {
	outbound.send(error_message(id, code, message));
}

async fn send_error_direct(socket: &mut WebSocket, id: Option<&Value>, code: &str, message: &str) {
	let _ = send_direct(socket, error_message(id, code, message)).await;
}

async fn send_direct(socket: &mut WebSocket, value: Value) -> Result<(), axum::Error> {
	let text = serde_json::to_string(&value).unwrap_or_else(|_| {
		"{\"v\":1,\"type\":\"error\",\"code\":\"internal\",\"message\":\"Request failed\"}".to_owned()
	});
	socket.send(Message::Text(text.into())).await
}

const fn store_error_code(error: &StoreError) -> &'static str {
	match error {
		StoreError::ActivationCode => "invalid_activation",
		StoreError::NameRequired => "name_required",
		StoreError::Credential => "invalid_credential",
		StoreError::PairingCode => "invalid_pairing",
		StoreError::Forbidden => "forbidden",
		StoreError::DeviceNotFound => "device_not_found",
		StoreError::NotPaired => "not_paired",
		StoreError::Invalid => "invalid_request",
		StoreError::Database(_) | StoreError::Lock => "unavailable",
	}
}

const fn store_error_message(error: &StoreError) -> &'static str {
	match error {
		StoreError::ActivationCode => "Activation code is invalid or expired",
		StoreError::NameRequired => "A name is required for this identity",
		StoreError::Credential => "Device credential is invalid or revoked",
		StoreError::PairingCode => "Pairing challenge is invalid or expired",
		StoreError::Forbidden => "Permission denied",
		StoreError::DeviceNotFound => "Device was not found",
		StoreError::NotPaired => "Computer is not paired",
		StoreError::Invalid => "Request is invalid",
		StoreError::Database(_) | StoreError::Lock => "Relay storage is unavailable",
	}
}

fn validate_push_endpoint(origin: &Url, endpoint: &str) -> Option<String> {
	if endpoint.len() > 2048 {
		return None;
	}
	let endpoint = Url::parse(endpoint).ok()?;
	if endpoint.origin() != origin.origin()
		|| !endpoint.username().is_empty()
		|| endpoint.password().is_some()
		|| endpoint.fragment().is_some()
		|| endpoint.query().is_some_and(|query| query != "up=1")
	{
		return None;
	}
	let topic = endpoint.path().strip_prefix('/')?;
	if topic.len() != 14
		|| !topic.starts_with("up")
		|| !topic[2..].bytes().all(|byte| byte.is_ascii_alphanumeric())
	{
		return None;
	}
	Some(topic.to_owned())
}

fn push_url(origin: &Url, target: &PushTarget) -> Option<Url> {
	let mut url = origin.clone();
	url.path_segments_mut()
		.ok()?
		.pop_if_empty()
		.push(&target.topic);
	Some(url)
}

fn push_urls_for_offline(
	origin: &Url,
	targets: &[PushTarget],
	online_devices: &HashSet<String>,
) -> Vec<Url> {
	targets
		.iter()
		.filter(|target| !online_devices.contains(&target.device_id))
		.filter_map(|target| push_url(origin, target))
		.collect()
}

#[cfg(test)]
mod tests {
	#[cfg(unix)]
	use std::os::unix::fs::PermissionsExt;
	use std::process::Stdio;

	use futures::{SinkExt, StreamExt};
	use tokio::{
		io::{AsyncBufReadExt, BufReader},
		process::{ChildStdout, Command},
	};
	use tokio_tungstenite::{connect_async, tungstenite::Message as ClientMessage};

	use super::*;

	type TestSocket =
		tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

	async fn test_connect(url: &str, credential: &str) -> TestSocket {
		let (mut socket, _) = connect_async(url).await.expect("connect websocket");
		socket
			.send(ClientMessage::Text(
				json!({
					"v": 1,
					"type": "auth",
					"id": "auth",
					"credential": credential
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send auth");
		let authenticated = test_receive_json(&mut socket).await;
		assert_eq!(authenticated["type"], "authenticated");
		socket
	}

	async fn test_receive_json(socket: &mut TestSocket) -> Value {
		loop {
			let message = tokio::time::timeout(Duration::from_secs(3), socket.next())
				.await
				.expect("websocket response timed out")
				.expect("websocket closed")
				.expect("websocket read failed");
			match message {
				ClientMessage::Text(text) => {
					return serde_json::from_str(&text).expect("valid JSON frame");
				},
				// tungstenite queues its automatic pong; the next read flushes it.
				ClientMessage::Ping(_) | ClientMessage::Pong(_) => {},
				ClientMessage::Close(frame) => panic!("unexpected websocket close: {frame:?}"),
				_ => {},
			}
		}
	}

	async fn test_register_instance(socket: &mut TestSocket, instance_id: &str, session_id: &str) {
		socket
			.send(ClientMessage::Text(
				json!({
					"v": 1,
					"type": "register",
					"id": format!("register-{instance_id}"),
					"instanceId": instance_id,
					"status": {
						"sessionId": session_id,
						"project": "/project",
						"title": "Live session",
						"state": "idle"
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send register");
		let request_id = format!("register-{instance_id}");
		loop {
			let response = test_receive_json(socket).await;
			if response["id"].as_str() == Some(request_id.as_str()) {
				assert_eq!(response["type"], "ok");
				return;
			}
		}
	}

	async fn test_get_instances(socket: &mut TestSocket) -> Vec<Value> {
		socket
			.send(ClientMessage::Text(
				json!({
					"v": 1,
					"type": "instances_get",
					"id": "instances"
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send instances_get");
		loop {
			let response = test_receive_json(socket).await;
			if response["id"] == "instances" {
				assert_eq!(response["type"], "instances");
				return response["instances"]
					.as_array()
					.expect("instance array")
					.clone();
			}
		}
	}

	fn test_frame_pump(
		mut socket: TestSocket,
	) -> (tokio::task::JoinHandle<()>, mpsc::Receiver<Value>) {
		let (sender, receiver) = mpsc::channel(32);
		let task = tokio::spawn(async move {
			while let Some(Ok(message)) = socket.next().await {
				if let ClientMessage::Text(text) = message
					&& sender
						.send(serde_json::from_str(&text).expect("valid JSON frame"))
						.await
						.is_err()
				{
					break;
				}
			}
		});
		(task, receiver)
	}

	async fn test_bun_step(reader: &mut BufReader<ChildStdout>) -> Value {
		let mut line = String::new();
		let bytes = tokio::time::timeout(Duration::from_secs(30), reader.read_line(&mut line))
			.await
			.expect("Bun integration step timed out")
			.expect("read Bun integration output");
		assert!(bytes > 0, "Bun integration client exited before its next step");
		serde_json::from_str(&line).expect("Bun integration step is valid JSON")
	}

	async fn test_host_deliver(socket: &mut TestSocket, to: &str, id: &str, payload: Value) {
		socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"deliver",
					"id":id,
					"to":to,
					"payload":payload
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send host response");
		let ack = test_receive_json(socket).await;
		assert_eq!(ack["type"], "ok", "relay rejected host response: {ack}");
	}

	async fn test_wait_instance_event(
		receiver: &mut mpsc::Receiver<Value>,
		instance_id: &str,
		online: bool,
	) {
		tokio::time::timeout(Duration::from_secs(3), async {
			while let Some(frame) = receiver.recv().await {
				let instance = &frame["instance"];
				if frame["type"] == "instance"
					&& instance["instanceId"] == instance_id
					&& instance["online"] == online
				{
					return;
				}
			}
			panic!("websocket closed before instance event");
		})
		.await
		.expect("instance event timed out");
	}

	#[tokio::test]
	async fn imagine_and_project_files_route_over_local_websocket_with_actor_targeting() {
		let root = tempfile::tempdir().expect("temporary store");
		let store = Arc::new(Store::open(&root.path().join("remote.sqlite3")).expect("open store"));
		let (code, _) = store
			.issue_activation_code(1, 60_000)
			.expect("issue identity code");
		let (desktop_credential, desktop) = store
			.activate(&code, "Alice", DeviceKind::Desktop, "Computer")
			.expect("activate computer");
		let (phone_credential, phone) = store
			.activate(&code, "Alice", DeviceKind::Phone, "Phone")
			.expect("activate phone");
		let (collaborator_code, _) = store
			.issue_activation_code(2, 60_000)
			.expect("issue collaborator identity code");
		let (collaborator_credential, collaborator) = store
			.activate(&collaborator_code, "Bob", DeviceKind::Phone, "Collaborator phone")
			.expect("activate collaborator phone");
		let (pairing_code, ..) = store
			.begin_pairing(&desktop, "Computer")
			.expect("begin pairing");
		store
			.confirm_pairing(&phone, &pairing_code)
			.expect("pair phone");

		let relay = Relay::new(store, None).expect("create relay");
		let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
			.await
			.expect("bind local relay");
		let address = listener.local_addr().expect("local relay address");
		let app = Router::new()
			.route("/v1", get(websocket))
			.with_state(WsState {
				relay,
				heartbeat_interval: Duration::from_secs(60),
				heartbeat_timeout: Duration::from_secs(120),
			});
		let server = tokio::spawn(async move {
			axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
				.await
				.expect("serve local relay");
		});
		let url = format!("ws://{address}/v1");
		let mut desktop_socket = test_connect(&url, &desktop_credential).await;
		let mut phone_socket = test_connect(&url, &phone_credential).await;
		let mut collaborator_socket = test_connect(&url, &collaborator_credential).await;
		test_register_instance(&mut desktop_socket, "instance", "session").await;

		let report_id = Uuid::new_v4().to_string();
		let instances = test_get_instances(&mut phone_socket).await;
		let computer_id = instances
			.iter()
			.find(|instance| instance["instanceId"] == "instance")
			.and_then(|instance| instance["computerId"].as_str())
			.expect("registered computer ID");
		phone_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"report",
						"id":report_id,
						"computerId":computer_id,
						"instanceId":"instance",
						"report":"dashboard",
						"range":"7d"
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send dashboard report request");
		let report_request = test_receive_json(&mut desktop_socket).await;
		assert_eq!(report_request["type"], "request");
		assert_eq!(report_request["payload"]["report"], "dashboard");
		assert_eq!(report_request["payload"]["range"], "7d");
		assert!(report_request["payload"].get("agent").is_none());
		let requester = report_request["from"]["connectionId"]
			.as_str()
			.expect("report request connection ID");
		test_host_deliver(
			&mut desktop_socket,
			requester,
			&report_id,
			json!({
				"type":"report",
				"id":report_id,
				"instanceId":"instance",
				"report":"dashboard",
				"data":{
					"range":"7d",
					"spotlight":[{"agent":"all"},{"agent":"main"},{"agent":"subagent"}],
					"supportsThroughput":true,
					"truncated":false
				}
			}),
		)
		.await;
		let delivered_report = test_receive_json(&mut phone_socket).await;
		assert_eq!(delivered_report["payload"]["report"], "dashboard");
		assert_eq!(
			delivered_report["payload"]["data"]["spotlight"]
				.as_array()
				.map(Vec::len),
			Some(3)
		);
		assert_eq!(delivered_report["payload"]["data"]["supportsThroughput"], true);

		let unsupported_report_id = Uuid::new_v4().to_string();
		phone_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"report",
						"id":unsupported_report_id,
						"computerId":computer_id,
						"instanceId":"instance",
						"report":"unknown"
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send unsupported report request");
		let unsupported_report_error = test_receive_json(&mut phone_socket).await;
		assert_eq!(unsupported_report_error["type"], "error");
		assert_eq!(unsupported_report_error["id"], unsupported_report_id);
		assert_eq!(unsupported_report_error["code"], "invalid_payload");

		let throughput_id = Uuid::new_v4().to_string();
		phone_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"report",
						"id":throughput_id,
						"computerId":computer_id,
						"instanceId":"instance",
						"report":"throughput"
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send throughput report request");
		let throughput_request = test_receive_json(&mut desktop_socket).await;
		assert_eq!(throughput_request["type"], "request");
		assert_eq!(throughput_request["payload"]["report"], "throughput");
		assert!(throughput_request["payload"].get("range").is_none());
		assert!(throughput_request["payload"].get("refresh").is_none());
		let throughput_requester = throughput_request["from"]["connectionId"]
			.as_str()
			.expect("throughput request connection ID");
		test_host_deliver(
			&mut desktop_socket,
			throughput_requester,
			&throughput_id,
			json!({
				"type":"report",
				"id":throughput_id,
				"instanceId":"instance",
				"report":"throughput",
				"data":{
					"sampledAt":1_800_000_000_000_i64,
					"windowSeconds":10,
					"inputTokensPerSecond":12.5,
					"outputTokensPerSecond":4.25
				}
			}),
		)
		.await;
		let delivered_throughput = test_receive_json(&mut phone_socket).await;
		assert_eq!(delivered_throughput["payload"]["report"], "throughput");
		assert_eq!(delivered_throughput["payload"]["data"]["windowSeconds"], 10);

		for (socket, id) in [
			(&mut phone_socket, "owner-subscribe"),
			(&mut collaborator_socket, "collaborator-subscribe"),
		] {
			socket
				.send(ClientMessage::Text(
					json!({
						"v":1,
						"type":"send",
						"instanceId":"instance",
						"payload":{"type":"subscribe","id":id,"sessionId":"session"}
					})
					.to_string()
					.into(),
				))
				.await
				.expect("send subscribe");
		}
		let owner_subscription = test_receive_json(&mut desktop_socket).await;
		let collaborator_subscription = test_receive_json(&mut desktop_socket).await;
		assert_eq!(owner_subscription["from"]["identityId"], phone.identity_id);
		assert_eq!(collaborator_subscription["from"]["identityId"], collaborator.identity_id);
		let owner_connection_id = owner_subscription["from"]["connectionId"]
			.as_str()
			.expect("owner connection ID");
		let collaborator_connection_id = collaborator_subscription["from"]["connectionId"]
			.as_str()
			.expect("collaborator connection ID");

		phone_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"project_files",
						"id":"files-invalid",
						"sessionId":"session",
						"path":"/etc"
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send invalid project path");
		let invalid_path = test_receive_json(&mut phone_socket).await;
		assert_eq!(invalid_path["type"], "error");
		assert_eq!(invalid_path["code"], "invalid_payload");

		phone_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"project_files",
						"id":"files-request",
						"sessionId":"session",
						"path":"sub/.."
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send project files request");
		let request = test_receive_json(&mut desktop_socket).await;
		assert_eq!(request["type"], "request");
		assert_eq!(request["payload"]["type"], "project_files");
		assert_eq!(request["payload"]["path"], "sub/..");
		assert_eq!(request["from"]["identityId"], phone.identity_id);

		let result = json!({
			"type":"project_files_result",
			"id":"files-request",
			"sessionId":"session",
			"path":"sub/..",
			"entries":[
				{"name":"..","directory":true},
				{"name":"main.ts","directory":false}
			]
		});
		desktop_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"deliver",
					"id":"wrong-file-target",
					"to":collaborator_connection_id,
					"payload":result
				})
				.to_string()
				.into(),
			))
			.await
			.expect("attempt wrong actor delivery");
		assert_eq!(test_receive_json(&mut desktop_socket).await["code"], "request_not_found");

		let mut wrong_path = result.clone();
		wrong_path["path"] = json!("sub/../elsewhere");
		desktop_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"deliver",
					"id":"wrong-file-path",
					"to":owner_connection_id,
					"payload":wrong_path
				})
				.to_string()
				.into(),
			))
			.await
			.expect("attempt mismatched path delivery");
		assert_eq!(test_receive_json(&mut desktop_socket).await["code"], "invalid_payload");

		let mut wrong_session = result.clone();
		wrong_session["sessionId"] = json!("stale-session");
		desktop_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"deliver",
					"id":"wrong-file-session",
					"to":owner_connection_id,
					"payload":wrong_session
				})
				.to_string()
				.into(),
			))
			.await
			.expect("attempt stale session delivery");
		assert_eq!(test_receive_json(&mut desktop_socket).await["code"], "stale_session");

		desktop_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"deliver",
					"id":"file-delivery",
					"to":owner_connection_id,
					"payload":result
				})
				.to_string()
				.into(),
			))
			.await
			.expect("deliver project file list");
		let delivered = test_receive_json(&mut phone_socket).await;
		assert_eq!(delivered["payload"]["type"], "project_files_result");
		assert_eq!(delivered["payload"]["entries"][0]["name"], "..");
		assert_eq!(test_receive_json(&mut desktop_socket).await["type"], "ok");

		phone_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"project_files",
						"id":"files-parent-path",
						"sessionId":"session",
						"path":"../../.."
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send nested parent project files request");
		let parent_request = test_receive_json(&mut desktop_socket).await;
		assert_eq!(parent_request["type"], "request");
		assert_eq!(parent_request["payload"]["type"], "project_files");
		assert_eq!(parent_request["payload"]["path"], "../../..");
		let parent_result = json!({
			"type":"project_files_result",
			"id":"files-parent-path",
			"sessionId":"session",
			"path":"../../..",
			"entries":[{"name":"..","directory":true}]
		});
		test_host_deliver(
			&mut desktop_socket,
			owner_connection_id,
			"parent-file-delivery",
			parent_result,
		)
		.await;
		let parent_delivered = test_receive_json(&mut phone_socket).await;
		assert_eq!(parent_delivered["payload"]["path"], "../../..");
		assert_eq!(parent_delivered["payload"]["entries"][0]["name"], "..");

		phone_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"action",
						"id":"imagine-owner",
						"sessionId":"session",
						"action":{"kind":"set_imagine","enabled":true}
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send Imagine toggle");
		let imagine_request = test_receive_json(&mut desktop_socket).await;
		assert_eq!(imagine_request["payload"]["action"]["kind"], "set_imagine");
		assert_eq!(imagine_request["payload"]["action"]["enabled"], true);
		assert_eq!(imagine_request["from"]["identityId"], phone.identity_id);
		desktop_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"deliver",
					"id":"imagine-ack-delivery",
					"to":owner_connection_id,
					"payload":{
						"type":"ack",
						"id":"imagine-owner",
						"accepted":true
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("deliver Imagine acknowledgement");
		let imagine_ack = test_receive_json(&mut phone_socket).await;
		assert_eq!(imagine_ack["payload"]["type"], "ack");
		assert_eq!(imagine_ack["payload"]["accepted"], true);
		assert_eq!(test_receive_json(&mut desktop_socket).await["type"], "ok");

		for (kind, accepted) in [("send", true), ("steer", false)] {
			let id = format!("{kind}-ack");
			phone_socket
				.send(ClientMessage::Text(
					json!({
						"v":1,
						"type":"send",
						"instanceId":"instance",
						"payload":{
							"type":"action",
							"id":id,
							"sessionId":"session",
							"action":{"kind":kind,"text":"local acknowledgement test"}
						}
					})
					.to_string()
					.into(),
				))
				.await
				.expect("send text action");
			let request = test_receive_json(&mut desktop_socket).await;
			assert_eq!(request["payload"]["action"]["kind"], kind);
			assert_eq!(request["from"]["identityId"], phone.identity_id);
			test_host_deliver(
				&mut desktop_socket,
				owner_connection_id,
				&format!("{kind}-ack-delivery"),
				json!({
					"type":"ack",
					"id":id,
					"accepted":accepted,
					"message":if accepted { "已接受" } else { "控制权已撤销" }
				}),
			)
			.await;
			let delivered_ack = test_receive_json(&mut phone_socket).await;
			assert_eq!(delivered_ack["payload"]["type"], "ack");
			assert_eq!(delivered_ack["payload"]["accepted"], accepted);
		}

		collaborator_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"action",
						"id":"imagine-collaborator",
						"sessionId":"session",
						"action":{"kind":"set_imagine","enabled":false}
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send collaborative Imagine request");
		let collaborative_request = test_receive_json(&mut desktop_socket).await;
		assert_eq!(collaborative_request["from"]["identityId"], collaborator.identity_id);
		assert_eq!(collaborative_request["payload"]["action"]["kind"], "set_imagine");

		phone_socket
			.send(ClientMessage::Text(
				json!({"v":1,"type":"instances_get","id":"resume-watch"})
					.to_string()
					.into(),
			))
			.await
			.expect("watch desktop status for session switches");
		assert_eq!(test_receive_json(&mut phone_socket).await["type"], "instances");
		collaborator_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"resume_sessions",
						"id":"collaborator-resume-list",
						"sessionId":"session"
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("attempt collaborator resume listing");
		let private_history_denied = test_receive_json(&mut collaborator_socket).await;
		assert_eq!(private_history_denied["type"], "error");
		assert_eq!(private_history_denied["code"], "owner_required");
		collaborator_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"file_download",
						"id":"collaborator-file-download",
						"sessionId":"session",
						"path":"/outside/private.bin",
						"offset":0
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("attempt collaborator local-file download");
		let file_download_denied = test_receive_json(&mut collaborator_socket).await;
		assert_eq!(file_download_denied["type"], "error");
		assert_eq!(file_download_denied["code"], "owner_required");

		phone_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"file_download",
						"id":"owner-file-download",
						"sessionId":"session",
						"path":"../outside/meeting.bin",
						"offset":0
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("request owner local-file download");
		let file_download_request = test_receive_json(&mut desktop_socket).await;
		assert_eq!(file_download_request["payload"]["type"], "file_download");
		assert_eq!(file_download_request["payload"]["path"], "../outside/meeting.bin");
		assert_eq!(file_download_request["payload"]["offset"], 0);
		test_host_deliver(
			&mut desktop_socket,
			owner_connection_id,
			"owner-file-download-result",
			json!({
				"type":"file_download_chunk",
				"id":"owner-file-download",
				"sessionId":"session",
				"path":"../outside/meeting.bin",
				"name":"meeting.bin",
				"mime":"application/octet-stream",
				"size":3,
				"version":"synthetic-version",
				"offset":0,
				"data":"AID/"
			}),
		)
		.await;
		let file_download_result = test_receive_json(&mut phone_socket).await;
		assert_eq!(file_download_result["payload"]["type"], "file_download_chunk");
		assert_eq!(file_download_result["payload"]["data"], "AID/");

		phone_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"resume_sessions",
						"id":"resume-list",
						"sessionId":"session"
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("request owner resume sessions");
		let resume_request = test_receive_json(&mut desktop_socket).await;
		assert_eq!(resume_request["payload"]["type"], "resume_sessions");
		assert_eq!(resume_request["from"]["identityId"], phone.identity_id);
		let resume_listing = json!({
			"type":"resume_sessions",
			"id":"resume-list",
			"sessionId":"session",
			"sessions":[{
				"id":"saved-session",
				"modifiedAt":1_800_000_000_000_u64,
				"title":"已保存会话",
				"preview":"可识别的消息摘要"
			}]
		});
		test_host_deliver(
			&mut desktop_socket,
			owner_connection_id,
			"resume-list-result",
			resume_listing,
		)
		.await;
		let delivered_listing = test_receive_json(&mut phone_socket).await;
		assert_eq!(delivered_listing["payload"]["type"], "resume_sessions");
		assert_eq!(delivered_listing["payload"]["sessions"][0]["id"], "saved-session");
		assert!(
			delivered_listing["payload"]["sessions"][0]
				.get("path")
				.is_none()
		);

		phone_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"resume_session",
						"id":"resume-select",
						"sessionId":"session",
						"targetSessionId":"saved-session"
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("select resume target by session ID");
		let resume_selection = test_receive_json(&mut desktop_socket).await;
		assert_eq!(resume_selection["payload"]["type"], "resume_session");
		assert_eq!(resume_selection["payload"]["targetSessionId"], "saved-session");
		test_host_deliver(
			&mut desktop_socket,
			owner_connection_id,
			"resume-select-result",
			json!({"type":"ack","id":"resume-select","accepted":true}),
		)
		.await;
		assert_eq!(test_receive_json(&mut phone_socket).await["payload"]["accepted"], true);

		desktop_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"status",
					"status":{
						"sessionId":"saved-session",
						"project":"/project",
						"title":"已恢复会话",
						"state":"idle"
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("publish the desktop's resumed session");
		let switched_instance = test_receive_json(&mut phone_socket).await;
		assert_eq!(switched_instance["type"], "instance");
		assert_eq!(switched_instance["instance"]["status"]["sessionId"], "saved-session");
		phone_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"subscribe",
						"id":"resume-follow-sub",
						"sessionId":"saved-session"
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("follow the desktop's resumed session");
		let follow_request = test_receive_json(&mut desktop_socket).await;
		assert_eq!(follow_request["payload"]["type"], "subscribe");
		assert_eq!(follow_request["payload"]["sessionId"], "saved-session");

		server.abort();
	}

	#[tokio::test]
	async fn session_state_and_actions_route_over_local_websocket_with_owner_gating() {
		let root = tempfile::tempdir().expect("temporary store");
		let store = Arc::new(Store::open(&root.path().join("remote.sqlite3")).expect("open store"));
		let (code, _) = store
			.issue_activation_code(1, 60_000)
			.expect("issue identity code");
		let (desktop_credential, desktop) = store
			.activate(&code, "Alice", DeviceKind::Desktop, "Computer")
			.expect("activate computer");
		let (phone_credential, phone) = store
			.activate(&code, "Alice", DeviceKind::Phone, "Phone")
			.expect("activate phone");
		let (collaborator_code, _) = store
			.issue_activation_code(2, 60_000)
			.expect("issue collaborator identity code");
		let (collaborator_credential, collaborator) = store
			.activate(&collaborator_code, "Bob", DeviceKind::Phone, "Collaborator phone")
			.expect("activate collaborator phone");
		let (pairing_code, ..) = store
			.begin_pairing(&desktop, "Computer")
			.expect("begin pairing");
		store
			.confirm_pairing(&phone, &pairing_code)
			.expect("pair phone");

		let relay = Relay::new(store, None).expect("create relay");
		let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
			.await
			.expect("bind local relay");
		let address = listener.local_addr().expect("local relay address");
		let app = Router::new()
			.route("/v1", get(websocket))
			.with_state(WsState {
				relay,
				heartbeat_interval: Duration::from_secs(60),
				heartbeat_timeout: Duration::from_secs(120),
			});
		let server = tokio::spawn(async move {
			axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
				.await
				.expect("serve local relay");
		});
		let url = format!("ws://{address}/v1");
		let mut desktop_socket = test_connect(&url, &desktop_credential).await;
		let mut phone_socket = test_connect(&url, &phone_credential).await;
		let mut collaborator_socket = test_connect(&url, &collaborator_credential).await;
		test_register_instance(&mut desktop_socket, "instance", "session").await;

		let subscribe_id = Uuid::new_v4().to_string();
		phone_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"subscribe",
						"id":subscribe_id,
						"sessionId":"session"
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send subscribe");
		let subscribe_route = test_receive_json(&mut desktop_socket).await;
		assert_eq!(subscribe_route["type"], "request");
		assert_eq!(subscribe_route["payload"]["type"], "subscribe");
		assert_eq!(subscribe_route["from"]["identityId"], phone.identity_id);
		let phone_connection_id = subscribe_route["from"]["connectionId"]
			.as_str()
			.expect("phone connection ID");

		desktop_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"deliver",
					"id":"snapshot-delivery",
					"to":phone_connection_id,
					"payload":{
						"type":"snapshot",
						"sessionId":"session",
						"seq":0,
						"blocks":[],
						"agents":[],
						"todos":[],
						"rights":{"mode":"owner"},
						"queuedMessages":{
							"steering":["steer me"],
							"followUp":["follow me"],
							"liveSteered":1
						},
						"promptPreset":"default",
						"promptPresets":["default","work"],
						"fastModeActive":true,
						"globalFastModeEnabled":false,
						"status":{
							"sessionId":"session",
							"project":"/project",
							"title":"Live session",
							"state":"idle"
						}
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("deliver snapshot");
		let snapshot = test_receive_json(&mut phone_socket).await;
		assert_eq!(snapshot["payload"]["type"], "snapshot");
		assert_eq!(
			snapshot["payload"]["queuedMessages"],
			json!({
				"steering":["steer me"],
				"followUp":["follow me"],
				"liveSteered":1
			})
		);
		assert_eq!(snapshot["payload"]["promptPreset"], "default");
		assert_eq!(snapshot["payload"]["promptPresets"], json!(["default", "work"]));
		assert_eq!(snapshot["payload"]["fastModeActive"], true);
		assert_eq!(snapshot["payload"]["globalFastModeEnabled"], false);
		assert_eq!(snapshot["payload"]["status"]["state"], "idle");
		assert_eq!(test_receive_json(&mut desktop_socket).await["type"], "ok");

		desktop_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"deliver",
					"id":"subscribed-delivery",
					"to":phone_connection_id,
					"payload":{
						"type":"subscribed",
						"id":subscribe_id,
						"sessionId":"session",
						"seq":0,
						"rights":{"mode":"owner"}
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("deliver subscribe completion");
		assert_eq!(test_receive_json(&mut phone_socket).await["payload"]["type"], "subscribed");
		assert_eq!(test_receive_json(&mut desktop_socket).await["type"], "ok");

		desktop_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"deliver",
					"id":"stale-delta",
					"to":phone_connection_id,
					"payload":{
						"type":"delta",
						"sessionId":"other-session",
						"seq":1,
						"globalFastModeEnabled":true
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("attempt to deliver a stale session delta");
		assert_eq!(test_receive_json(&mut desktop_socket).await["code"], "stale_session");

		test_host_deliver(
			&mut desktop_socket,
			phone_connection_id,
			"state-delta",
			json!({
				"type":"delta",
				"sessionId":"session",
				"seq":1,
				"queuedMessages":{
					"steering":["new steer"],
					"followUp":[],
					"liveSteered":0
				},
				"promptPreset":"work",
				"promptPresets":["default","work"],
				"fastModeActive":false,
				"globalFastModeEnabled":true,
				"status":{
					"sessionId":"session",
					"project":"/project",
					"title":"Live session",
					"state":"working"
				}
			}),
		)
		.await;
		let delta = test_receive_json(&mut phone_socket).await;
		assert_eq!(delta["type"], "delivery");
		assert_eq!(delta["payload"]["type"], "delta");
		assert_eq!(delta["payload"]["queuedMessages"]["steering"], json!(["new steer"]));
		assert_eq!(delta["payload"]["promptPreset"], "work");
		assert_eq!(delta["payload"]["fastModeActive"], false);
		assert_eq!(delta["payload"]["globalFastModeEnabled"], true);
		assert_eq!(delta["payload"]["status"]["state"], "working");

		let collaborator_subscribe_id = Uuid::new_v4().to_string();
		collaborator_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"subscribe",
						"id":collaborator_subscribe_id,
						"sessionId":"session"
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send collaborator subscribe");
		let collaborator_subscribe = test_receive_json(&mut desktop_socket).await;
		assert_eq!(collaborator_subscribe["type"], "request");
		assert_eq!(collaborator_subscribe["payload"]["type"], "subscribe");
		assert_eq!(collaborator_subscribe["from"]["identityId"], collaborator.identity_id);
		let collaborator_connection_id = collaborator_subscribe["from"]["connectionId"]
			.as_str()
			.expect("collaborator connection ID");
		test_host_deliver(
			&mut desktop_socket,
			collaborator_connection_id,
			"collaborator-snapshot",
			json!({
				"type":"snapshot",
				"sessionId":"session",
				"seq":0,
				"blocks":[],
				"agents":[],
				"todos":[],
				"rights":{"mode":"controller"},
				"status":{
					"sessionId":"session",
					"project":"/project",
					"title":"Live session",
					"state":"idle"
				}
			}),
		)
		.await;
		assert_eq!(test_receive_json(&mut collaborator_socket).await["payload"]["type"], "snapshot");
		test_host_deliver(
			&mut desktop_socket,
			collaborator_connection_id,
			"collaborator-subscribed",
			json!({
				"type":"subscribed",
				"id":collaborator_subscribe_id,
				"sessionId":"session",
				"seq":0,
				"rights":{"mode":"controller"}
			}),
		)
		.await;
		assert_eq!(
			test_receive_json(&mut collaborator_socket).await["payload"]["type"],
			"subscribed"
		);

		collaborator_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"action",
						"id":"collaborator-fast",
						"sessionId":"session",
						"action":{"kind":"global_fast","enabled":true}
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send collaborator Global Fast");
		let owner_required = test_receive_json(&mut collaborator_socket).await;
		assert_eq!(owner_required["type"], "error");
		assert_eq!(owner_required["id"], "collaborator-fast");
		assert_eq!(owner_required["code"], "owner_required");

		collaborator_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"action",
						"id":"collaborator-preset-null",
						"sessionId":"session",
						"action":{"kind":"prompt_preset","preset":null}
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send malformed prompt preset");
		let malformed_preset = test_receive_json(&mut collaborator_socket).await;
		assert_eq!(malformed_preset["type"], "error");
		assert_eq!(malformed_preset["id"], "collaborator-preset-null");
		assert_eq!(malformed_preset["code"], "invalid_payload");

		collaborator_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"action",
						"id":"collaborator-preset",
						"sessionId":"session",
						"action":{"kind":"prompt_preset","preset":"work"}
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send collaborator prompt preset");
		let preset_request = test_receive_json(&mut desktop_socket).await;
		assert_eq!(preset_request["type"], "request");
		assert_eq!(preset_request["payload"]["action"]["kind"], "prompt_preset");
		assert_eq!(preset_request["payload"]["action"]["preset"], "work");
		assert_eq!(preset_request["from"]["identityId"], collaborator.identity_id);
		test_host_deliver(
			&mut desktop_socket,
			collaborator_connection_id,
			"preset-ack",
			json!({"type":"ack","id":"collaborator-preset","accepted":true}),
		)
		.await;
		assert_eq!(test_receive_json(&mut collaborator_socket).await["payload"]["accepted"], true);

		collaborator_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"action",
						"id":"collaborator-goal",
						"sessionId":"session",
						"action":{"kind":"goal","op":"set","objective":"Review this code\nand explain the risks."}
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send collaborator Goal action");
		let goal_request = test_receive_json(&mut desktop_socket).await;
		assert_eq!(goal_request["type"], "request");
		assert_eq!(goal_request["payload"]["action"]["kind"], "goal");
		assert_eq!(goal_request["payload"]["action"]["op"], "set");
		assert_eq!(
			goal_request["payload"]["action"]["objective"],
			"Review this code\nand explain the risks."
		);
		assert_eq!(goal_request["from"]["identityId"], collaborator.identity_id);
		test_host_deliver(
			&mut desktop_socket,
			collaborator_connection_id,
			"goal-ack",
			json!({"type":"ack","id":"collaborator-goal","accepted":true}),
		)
		.await;
		assert_eq!(test_receive_json(&mut collaborator_socket).await["payload"]["accepted"], true);

		collaborator_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"action",
						"id":"collaborator-goal-drop-unconfirmed",
						"sessionId":"session",
						"action":{"kind":"goal","op":"drop"}
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send unconfirmed Goal drop");
		let unconfirmed_goal_drop = test_receive_json(&mut collaborator_socket).await;
		assert_eq!(unconfirmed_goal_drop["type"], "error");
		assert_eq!(unconfirmed_goal_drop["id"], "collaborator-goal-drop-unconfirmed");
		assert_eq!(unconfirmed_goal_drop["code"], "invalid_payload");

		phone_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"action",
						"id":"owner-fast-null",
						"sessionId":"session",
						"action":{"kind":"global_fast","enabled":null}
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send malformed Global Fast");
		let malformed_fast = test_receive_json(&mut phone_socket).await;
		assert_eq!(malformed_fast["type"], "error");
		assert_eq!(malformed_fast["id"], "owner-fast-null");
		assert_eq!(malformed_fast["code"], "invalid_payload");

		phone_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"action",
						"id":"owner-fast-toggle",
						"sessionId":"session",
						"action":{"kind":"global_fast"}
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send owner Global Fast toggle");
		let fast_request = test_receive_json(&mut desktop_socket).await;
		assert_eq!(fast_request["type"], "request");
		assert_eq!(fast_request["payload"]["action"], json!({"kind":"global_fast"}));
		assert_eq!(fast_request["from"]["identityId"], phone.identity_id);
		test_host_deliver(
			&mut desktop_socket,
			phone_connection_id,
			"fast-ack",
			json!({"type":"ack","id":"owner-fast-toggle","accepted":true}),
		)
		.await;
		assert_eq!(test_receive_json(&mut phone_socket).await["payload"]["accepted"], true);

		phone_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"action",
						"id":"owner-fast-explicit",
						"sessionId":"session",
						"action":{"kind":"global_fast","enabled":true}
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send explicit owner Global Fast setting");
		let explicit_fast_request = test_receive_json(&mut desktop_socket).await;
		assert_eq!(explicit_fast_request["type"], "request");
		assert_eq!(
			explicit_fast_request["payload"]["action"],
			json!({"kind":"global_fast","enabled":true})
		);
		test_host_deliver(
			&mut desktop_socket,
			phone_connection_id,
			"explicit-fast-ack",
			json!({"type":"ack","id":"owner-fast-explicit","accepted":true}),
		)
		.await;
		assert_eq!(test_receive_json(&mut phone_socket).await["payload"]["accepted"], true);

		let request_id = Uuid::new_v4().to_string();
		phone_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"block_text",
						"id":request_id,
						"sessionId":"session",
						"blockId":"user:42",
						"field":"editableText",
						"offset":8190,
						"limit":65536,
						"branchRevision":7
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send block text route");
		let block_text_request = test_receive_json(&mut desktop_socket).await;
		assert_eq!(block_text_request["type"], "request");
		assert_eq!(block_text_request["payload"]["type"], "block_text");
		assert_eq!(block_text_request["payload"]["id"], request_id);
		assert_eq!(block_text_request["payload"]["blockId"], "user:42");
		assert_eq!(block_text_request["payload"]["field"], "editableText");
		assert_eq!(block_text_request["payload"]["branchRevision"], 7);
		assert_eq!(block_text_request["from"]["identityId"], phone.identity_id);
		let chunk = "中".repeat(2730);
		let response = json!({
			"v":1,
			"type":"deliver",
			"id":"block-text-delivery",
			"to":phone_connection_id,
			"payload":{
				"type":"block_text",
				"id":request_id,
				"sessionId":"session",
				"blockId":"user:42",
				"field":"editableText",
				"offset":8190,
				"totalBytes":16380,
				"text":chunk
			}
		});
		let mut stale_response = response.clone();
		stale_response["payload"]["sessionId"] = json!("other-session");
		desktop_socket
			.send(ClientMessage::Text(stale_response.to_string().into()))
			.await
			.expect("attempt to deliver from wrong session");
		assert_eq!(test_receive_json(&mut desktop_socket).await["code"], "stale_session");

		desktop_socket
			.send(ClientMessage::Text(response.to_string().into()))
			.await
			.expect("deliver block text chunk");
		let delivered = test_receive_json(&mut phone_socket).await;
		assert_eq!(delivered["type"], "delivery");
		assert_eq!(delivered["payload"]["id"], request_id);
		assert_eq!(delivered["payload"]["text"], chunk);
		assert_eq!(delivered["payload"]["totalBytes"], 16380);
		assert_eq!(test_receive_json(&mut desktop_socket).await["type"], "ok");

		desktop_socket
			.send(ClientMessage::Text(response.to_string().into()))
			.await
			.expect("attempt to deliver a second response");
		assert_eq!(test_receive_json(&mut desktop_socket).await["code"], "request_not_found");

		let wrong_session_id = Uuid::new_v4().to_string();
		phone_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"instance",
					"payload":{
						"type":"block_text",
						"id":wrong_session_id,
						"sessionId":"other-session",
						"blockId":"user:42",
						"field":"text",
						"offset":0,
						"limit":65536
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send wrong-session route");
		let rejected = test_receive_json(&mut phone_socket).await;
		assert_eq!(rejected["type"], "error");
		assert_eq!(rejected["code"], "stale_session");

		server.abort();
	}

	#[tokio::test]
	async fn large_launcher_catalog_round_trips_to_mobile_and_routes_launches() {
		let root = tempfile::tempdir().expect("temporary store");
		let store = Arc::new(Store::open(&root.path().join("remote.sqlite3")).expect("open store"));
		let (activation_code, _) = store
			.issue_activation_code(1, 60_000)
			.expect("issue activation code");
		let (desktop_credential, desktop) = store
			.activate(&activation_code, "Alice", DeviceKind::Desktop, "Workstation")
			.expect("activate computer");
		let (phone_credential, phone) = store
			.activate(&activation_code, "Alice", DeviceKind::Phone, "Phone")
			.expect("activate phone");
		let (pairing_code, ..) = store
			.begin_pairing(&desktop, "Workstation")
			.expect("begin pairing");
		store
			.confirm_pairing(&phone, &pairing_code)
			.expect("pair phone");

		let mut models = (0..516)
			.map(|index| {
				let mut model = format!("provider/model-{index:03}");
				model.push_str(&"x".repeat(32 - model.len()));
				model
			})
			.collect::<Vec<_>>();
		let longest_model = format!("provider/{}", "x".repeat(503));
		assert_eq!(longest_model.len(), 512);
		models.push(longest_model.clone());
		let efforts_by_model = models
			.iter()
			.map(|model| (model.clone(), json!(["off", "auto", "low", "medium", "high", "xhigh"])))
			.collect::<serde_json::Map<_, _>>();
		let other_models = (600..604)
			.map(|index| {
				let mut model = format!("provider/model-{index:03}");
				model.push_str(&"x".repeat(32 - model.len()));
				model
			})
			.collect::<Vec<_>>();
		let other_model = other_models[0].clone();
		let registration = json!({
			"v":1,
			"type":"launch_register",
			"id":"large-register",
			"projects":[
				{
					"projectId":"trusted-home",
					"label":"Home",
					"models":models,
					"effortsByModel":efforts_by_model
				},
				{
					"projectId":"trusted-work",
					"label":"Work",
					"models":other_models,
					"effortsByModel":{}
				}
			]
		});
		let wire_bytes = serde_json::to_vec(&registration)
			.expect("serialize registration")
			.len();
		assert_eq!(wire_bytes, 60_771);
		assert!(wire_bytes > 48 * 1024);
		assert!(wire_bytes <= MAX_LAUNCH_REGISTRATION_BYTES);
		let computer_id = store
			.authenticate(&desktop_credential)
			.expect("authenticate paired computer")
			.computer
			.expect("paired computer")
			.computer_id;

		let relay = Relay::new(store, None).expect("create relay");
		let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
			.await
			.expect("bind local relay");
		let address = listener.local_addr().expect("local relay address");
		let app = Router::new()
			.route("/v1", get(websocket))
			.with_state(WsState {
				relay,
				heartbeat_interval: Duration::from_secs(60),
				heartbeat_timeout: Duration::from_secs(120),
			});
		let server = tokio::spawn(async move {
			axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
				.await
				.expect("serve local relay");
		});
		let url = format!("ws://{address}/v1");
		let mut desktop_socket = test_connect(&url, &desktop_credential).await;
		let mut phone_socket = test_connect(&url, &phone_credential).await;
		phone_socket
			.send(ClientMessage::Text(
				json!({"v":1,"type":"launchers_get","id":"launchers-before"})
					.to_string()
					.into(),
			))
			.await
			.expect("watch launchers before registration");
		let before_registration = test_receive_json(&mut phone_socket).await;
		assert_eq!(before_registration["type"], "launchers");
		assert_eq!(before_registration["launchers"], json!([]));

		desktop_socket
			.send(ClientMessage::Text(registration.to_string().into()))
			.await
			.expect("send launcher registration");
		let registered = test_receive_json(&mut desktop_socket).await;
		assert_eq!(registered["type"], "ok");
		assert_eq!(registered["id"], "large-register");
		let presence = test_receive_json(&mut phone_socket).await;
		assert_eq!(presence["type"], "launcher_presence");
		assert_eq!(presence["state"], "online");
		assert_eq!(presence["launcher"]["projects"].as_array().map(Vec::len), Some(2));
		assert_eq!(
			presence["launcher"]["projects"][0]["models"]
				.as_array()
				.map(Vec::len),
			Some(517)
		);
		assert_eq!(
			presence["launcher"]["projects"][0]["models"][516]
				.as_str()
				.map(str::len),
			Some(512)
		);
		assert_eq!(
			presence["launcher"]["projects"][0]["effortsByModel"][&longest_model],
			json!(["off", "auto", "low", "medium", "high", "xhigh"])
		);
		assert_eq!(presence["launcher"]["projects"][1]["projectId"], "trusted-work");
		assert_eq!(
			presence["launcher"]["projects"][1]["models"]
				.as_array()
				.map(Vec::len),
			Some(4)
		);

		let oversized_efforts = (0..MAX_LAUNCH_EFFORTS)
			.map(|index| format!("{index:03}{}", "x".repeat(509)))
			.collect::<Vec<_>>();
		let mut over_budget = registration.clone();
		over_budget["id"] = json!("over-budget-register");
		over_budget["projects"][0]["effortsByModel"][&longest_model] = json!(oversized_efforts);
		let over_budget_bytes = serde_json::to_vec(&over_budget)
			.expect("serialize over-budget registration")
			.len();
		assert!(over_budget_bytes > MAX_LAUNCH_REGISTRATION_BYTES);
		assert!(over_budget_bytes < MAX_FRAME_BYTES);
		desktop_socket
			.send(ClientMessage::Text(over_budget.to_string().into()))
			.await
			.expect("send over-budget registration");
		let rejected = test_receive_json(&mut desktop_socket).await;
		assert_eq!(rejected["type"], "error");
		assert_eq!(rejected["id"], "over-budget-register");
		assert_eq!(rejected["code"], "payload_too_large");

		phone_socket
			.send(ClientMessage::Text(
				json!({"v":1,"type":"launchers_get","id":"launchers-after"})
					.to_string()
					.into(),
			))
			.await
			.expect("list registered launchers");
		let launcher_list = test_receive_json(&mut phone_socket).await;
		assert_eq!(launcher_list["type"], "launchers");
		assert_eq!(launcher_list["id"], "launchers-after");
		assert_eq!(launcher_list["launchers"].as_array().map(Vec::len), Some(1));
		assert_eq!(
			launcher_list["launchers"][0]["projects"][0]["models"]
				.as_array()
				.map(Vec::len),
			Some(517)
		);

		phone_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"launch_request",
					"id":"long-model-launch",
					"computerId":computer_id,
					"projectId":"trusted-home",
					"model":longest_model,
					"effort":"xhigh"
				})
				.to_string()
				.into(),
			))
			.await
			.expect("request launch with 512-byte model selector");
		let forwarded = test_receive_json(&mut desktop_socket).await;
		assert_eq!(forwarded["type"], "launch_request");
		assert_eq!(forwarded["payload"]["projectId"], "trusted-home");
		assert_eq!(forwarded["payload"]["model"].as_str().map(str::len), Some(512));
		assert_eq!(forwarded["payload"]["effort"], "xhigh");
		let pending = test_receive_json(&mut phone_socket).await;
		assert_eq!(pending["type"], "launch_pending");
		assert_eq!(pending["requestId"], "long-model-launch");

		phone_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"launch_request",
					"id":"second-project-launch",
					"computerId":computer_id,
					"projectId":"trusted-work",
					"model":other_model
				})
				.to_string()
				.into(),
			))
			.await
			.expect("request launch from second trusted project");
		let second_project = test_receive_json(&mut desktop_socket).await;
		assert_eq!(second_project["type"], "launch_request");
		assert_eq!(second_project["payload"]["projectId"], "trusted-work");
		assert_eq!(second_project["payload"]["model"].as_str().map(str::len), Some(32));
		assert_eq!(test_receive_json(&mut phone_socket).await["requestId"], "second-project-launch");
		server.abort();
	}

	#[tokio::test]
	async fn stalled_desktop_expires_without_unpairing_phone_or_offlining_another_host() {
		let root = tempfile::tempdir().expect("temporary store");
		let store = Arc::new(Store::open(&root.path().join("remote.sqlite3")).expect("open store"));
		let (code, _) = store
			.issue_activation_code(1, 60_000)
			.expect("issue identity code");
		let (desktop_credential, desktop) = store
			.activate(&code, "Alice", DeviceKind::Desktop, "Computer")
			.expect("activate computer");
		let (other_desktop_credential, other_desktop) = store
			.activate(&code, "Alice", DeviceKind::Desktop, "Other computer")
			.expect("activate other computer");
		let (phone_credential, phone) = store
			.activate(&code, "Alice", DeviceKind::Phone, "Phone")
			.expect("activate phone");
		let (pairing_code, ..) = store
			.begin_pairing(&desktop, "Computer")
			.expect("begin pairing");
		store
			.confirm_pairing(&phone, &pairing_code)
			.expect("confirm pairing");
		let (other_pairing_code, ..) = store
			.begin_pairing(&other_desktop, "Other computer")
			.expect("begin other pairing");
		store
			.confirm_pairing(&phone, &other_pairing_code)
			.expect("confirm other pairing");

		let relay = Relay::new(store, None).expect("create relay");
		let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
			.await
			.expect("bind local relay");
		let address = listener.local_addr().expect("local relay address");
		let app = Router::new()
			.route("/v1", get(websocket))
			.with_state(WsState {
				relay,
				heartbeat_interval: Duration::from_millis(100),
				heartbeat_timeout: Duration::from_millis(500),
			});
		let server = tokio::spawn(async move {
			axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
				.await
				.expect("serve local relay");
		});
		let url = format!("ws://{address}/v1");

		let mut phone_socket = test_connect(&url, &phone_credential).await;
		assert!(test_get_instances(&mut phone_socket).await.is_empty());
		let (phone_pump, mut phone_frames) = test_frame_pump(phone_socket);

		// Leaving this socket unread reproduces an abruptly powered-off host:
		// it cannot answer the relay's WebSocket Ping.
		let mut stalled_desktop = test_connect(&url, &desktop_credential).await;
		test_register_instance(&mut stalled_desktop, "host-a", "session-a").await;
		test_wait_instance_event(&mut phone_frames, "host-a", true).await;

		let bun_script = format!(
			r#"
const socket = new WebSocket({});
let registered = false;
const fail = (code) => process.exit(code);
socket.addEventListener("open", () => socket.send(JSON.stringify({{
  v: 1,
  type: "auth",
  id: "bun-auth",
  credential: {}
}})));
socket.addEventListener("message", event => {{
  const frame = JSON.parse(event.data);
  if (frame.type === "authenticated") {{
    socket.send(JSON.stringify({{
      v: 1,
      type: "register",
      id: "bun-register",
      instanceId: "host-b",
      status: {{
        sessionId: "session-b",
        project: "/project",
        title: "Live session",
        state: "idle"
      }}
    }}));
  }} else if (frame.id === "bun-register") {{
    if (frame.type !== "ok") fail(2);
    registered = true;
    setTimeout(() => {{
      if (!registered || socket.readyState !== WebSocket.OPEN) fail(3);
      process.exit(0);
    }}, 3000);
  }}
}});
socket.addEventListener("error", () => fail(4));
socket.addEventListener("close", () => {{ if (registered) fail(5); }});
setTimeout(() => fail(6), 5000);
"#,
			serde_json::to_string(&url).expect("encode websocket URL"),
			serde_json::to_string(&other_desktop_credential).expect("encode test credential"),
		);
		let bun_connection = tokio::spawn(async move {
			tokio::process::Command::new("bun")
				.arg("--eval")
				.arg(bun_script)
				.output()
				.await
				.expect("run Bun desktop WebSocket client")
		});
		test_wait_instance_event(&mut phone_frames, "host-b", true).await;

		test_wait_instance_event(&mut phone_frames, "host-a", false).await;
		phone_pump.abort();
		drop(stalled_desktop);

		// A phone reconnect is still authenticated; its transient disconnect
		// must not remove the still-live desktop session.
		let mut reconnected_phone = test_connect(&url, &phone_credential).await;
		let instances = test_get_instances(&mut reconnected_phone).await;
		assert!(instances.iter().any(|instance| {
			instance["instanceId"] == "host-a" && instance["online"].as_bool() == Some(false)
		}));
		assert!(instances.iter().any(|instance| {
			instance["instanceId"] == "host-b" && instance["online"].as_bool() == Some(true)
		}));

		// The same desktop device can replace its expired session connection
		// without taking the other host offline.
		let mut replacement_desktop = test_connect(&url, &desktop_credential).await;
		test_register_instance(&mut replacement_desktop, "host-a", "session-a-replaced").await;
		let instances = test_get_instances(&mut reconnected_phone).await;
		assert!(instances.iter().any(|instance| {
			instance["instanceId"] == "host-a"
				&& instance["online"].as_bool() == Some(true)
				&& instance["status"]["sessionId"] == "session-a-replaced"
		}));
		assert!(instances.iter().any(|instance| {
			instance["instanceId"] == "host-b" && instance["online"].as_bool() == Some(true)
		}));

		let bun_output = bun_connection.await.expect("Bun client task");
		assert!(
			bun_output.status.success(),
			"Bun WebSocket failed while idle: stdout={:?}, stderr={:?}",
			String::from_utf8_lossy(&bun_output.stdout),
			String::from_utf8_lossy(&bun_output.stderr),
		);
		server.abort();
	}

	#[tokio::test]
	async fn instance_disconnect_is_listed_offline_and_rejects_new_subscription() {
		let root = tempfile::tempdir().expect("temporary store");
		let store = Arc::new(Store::open(&root.path().join("remote.sqlite3")).expect("open store"));
		let (code, _) = store
			.issue_activation_code(1, 60_000)
			.expect("issue identity code");
		let (desktop_credential, desktop) = store
			.activate(&code, "Alice", DeviceKind::Desktop, "Computer")
			.expect("activate computer");
		let (phone_credential, phone) = store
			.activate(&code, "Alice", DeviceKind::Phone, "Phone")
			.expect("activate phone");
		let (viewer_credential, _) = store
			.activate(&code, "Alice", DeviceKind::Desktop, "Viewer desktop")
			.expect("activate desktop viewer");
		let (pairing_code, ..) = store
			.begin_pairing(&desktop, "Computer")
			.expect("begin pairing");
		store
			.confirm_pairing(&phone, &pairing_code)
			.expect("confirm pairing");
		let desktop = store
			.authenticate(&desktop_credential)
			.expect("authenticate desktop");
		let phone = store
			.authenticate(&phone_credential)
			.expect("authenticate phone");
		let viewer = store
			.authenticate(&viewer_credential)
			.expect("authenticate desktop viewer");
		assert!(viewer.computer.is_none(), "a desktop viewer need not be a paired host");
		let relay = Relay::new(store, None).expect("create relay");
		let (desktop_sender, _desktop_receiver) = mpsc::channel(8);
		let desktop_cancel = CancellationToken::new();
		let desktop_connection = "desktop-connection";
		assert!(relay.register_connection(desktop_connection, Client {
			device:              desktop,
			outbound:            Outbound {
				sender:       desktop_sender,
				queued_bytes: Arc::new(AtomicUsize::new(0)),
				cancellation: desktop_cancel.clone(),
				closing:      Arc::new(AtomicBool::new(false)),
			},
			cancellation:        desktop_cancel,
			registered_instance: None,
			registered_launcher: false,
			subscription:        None,
			watching_instances:  false,
			watching_launchers:  false,
		},));
		let (phone_sender, _phone_receiver) = mpsc::channel(8);
		let phone_cancel = CancellationToken::new();
		assert!(relay.register_connection("phone-connection", Client {
			device:              phone,
			outbound:            Outbound {
				sender:       phone_sender,
				queued_bytes: Arc::new(AtomicUsize::new(0)),
				cancellation: phone_cancel.clone(),
				closing:      Arc::new(AtomicBool::new(false)),
			},
			cancellation:        phone_cancel,
			registered_instance: None,
			registered_launcher: false,
			subscription:        None,
			watching_instances:  false,
			watching_launchers:  false,
		},));
		let (viewer_sender, _viewer_receiver) = mpsc::channel(8);
		let viewer_cancel = CancellationToken::new();
		assert!(relay.register_connection("viewer-connection", Client {
			device:              viewer,
			outbound:            Outbound {
				sender:       viewer_sender,
				queued_bytes: Arc::new(AtomicUsize::new(0)),
				cancellation: viewer_cancel.clone(),
				closing:      Arc::new(AtomicBool::new(false)),
			},
			cancellation:        viewer_cancel,
			registered_instance: None,
			registered_launcher: false,
			subscription:        None,
			watching_instances:  false,
			watching_launchers:  false,
		},));
		let status = json!({
			"sessionId":"session",
			"project":"project",
			"title":"Title",
			"state":"idle"
		});
		relay
			.register_instance(desktop_connection, "instance", status)
			.expect("register instance");
		assert_eq!(
			relay
				.instance_snapshot("phone-connection")
				.expect("online list")[0]["online"],
			true
		);
		assert_eq!(
			relay
				.instance_snapshot("viewer-connection")
				.expect("desktop viewer instance list")[0]["online"],
			true
		);
		assert_eq!(
			relay
				.route_request(
					"viewer-connection",
					"instance",
					json!({"type":"subscribe","sessionId":"session","id":"desktop-subscribe"})
				)
				.expect("desktop viewer can subscribe")
				.0,
			desktop_connection
		);
		relay.remove_connection(desktop_connection);
		assert_eq!(
			relay
				.instance_snapshot("phone-connection")
				.expect("offline list")[0]["online"],
			false
		);
		assert_eq!(
			relay
				.route_request(
					"phone-connection",
					"instance",
					json!({"type":"subscribe","sessionId":"session","id":"subscribe"})
				)
				.expect_err("offline instance rejects detail route"),
			"instance_offline"
		);
	}

	#[tokio::test]
	async fn owner_directory_protocol_is_private_and_routes_dynamic_launches_over_websocket() {
		let root = tempfile::tempdir().expect("temporary store");
		let store = Arc::new(Store::open(&root.path().join("remote.sqlite3")).expect("open store"));
		let (owner_code, _) = store
			.issue_activation_code(1, 60_000)
			.expect("issue owner activation");
		let (desktop_credential, desktop) = store
			.activate(&owner_code, "Owner", DeviceKind::Desktop, "Workstation")
			.expect("activate desktop");
		let (owner_phone_credential, owner_phone) = store
			.activate(&owner_code, "Owner", DeviceKind::Phone, "Owner phone")
			.expect("activate owner phone");
		let (pairing_code, ..) = store
			.begin_pairing(&desktop, "Workstation")
			.expect("begin pairing");
		store
			.confirm_pairing(&owner_phone, &pairing_code)
			.expect("pair owner phone");
		let (guest_code, _) = store
			.issue_activation_code(2, 60_000)
			.expect("issue guest activation");
		let (guest_credential, _) = store
			.activate(&guest_code, "Guest", DeviceKind::Phone, "Guest phone")
			.expect("activate guest phone");
		let computer_id = store
			.authenticate(&desktop_credential)
			.expect("authenticate desktop")
			.computer
			.expect("paired computer")
			.computer_id;

		let relay = Relay::new(store, None).expect("create relay");
		let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
			.await
			.expect("bind local relay");
		let address = listener.local_addr().expect("local relay address");
		let app = Router::new()
			.route("/v1", get(websocket))
			.with_state(WsState {
				relay,
				heartbeat_interval: Duration::from_secs(60),
				heartbeat_timeout: Duration::from_secs(120),
			});
		let server = tokio::spawn(async move {
			axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
				.await
				.expect("serve local relay");
		});
		let url = format!("ws://{address}/v1");
		let mut desktop_socket = test_connect(&url, &desktop_credential).await;
		let mut owner_socket = test_connect(&url, &owner_phone_credential).await;
		let mut guest_socket = test_connect(&url, &guest_credential).await;
		for socket in [&mut owner_socket, &mut guest_socket] {
			socket
				.send(ClientMessage::Text(
					json!({"v":1,"type":"launchers_get","id":"watch-launchers"})
						.to_string()
						.into(),
				))
				.await
				.expect("watch launcher list");
			assert_eq!(test_receive_json(socket).await["type"], "launchers");
		}
		desktop_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"launch_register",
					"id":"owner-directory-register",
					"directoryMode":"owner",
					"projects":[{
						"projectId":"initial-project",
						"label":"Initial",
						"models":["provider/model"],
						"effortsByModel":{"provider/model":["low"]}
					}]
				})
				.to_string()
				.into(),
			))
			.await
			.expect("register owner directory launcher");
		assert_eq!(test_receive_json(&mut desktop_socket).await["type"], "ok");
		let owner_presence = test_receive_json(&mut owner_socket).await;
		let guest_presence = test_receive_json(&mut guest_socket).await;
		assert_eq!(owner_presence["launcher"]["directoryMode"], "owner");
		assert_eq!(guest_presence["launcher"]["directoryMode"], "owner");
		assert!(!owner_presence.to_string().contains("/private/dynamic"));
		assert!(!guest_presence.to_string().contains("/private/dynamic"));

		owner_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"launch_directory_request",
					"id":"owner-directory-list",
					"computerId":computer_id,
					"action":"list"
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send owner directory request");
		let directory_request = tokio::select! {
			frame = test_receive_json(&mut desktop_socket) => frame,
			frame = test_receive_json(&mut owner_socket) => panic!("owner request failed: {frame}"),
		};
		assert_eq!(directory_request["type"], "launch_directory_request");
		assert_eq!(directory_request["from"]["identityId"], owner_presence["launcher"]["ownerId"]);
		assert_eq!(directory_request["payload"]["action"], "list");
		assert!(directory_request["payload"].get("path").is_none());
		desktop_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"launch_directory_result",
					"requestId":"owner-directory-list",
					"computerId":computer_id,
					"action":"list",
					"state":"ok",
					"path":"/private/dynamic",
					"startingDirectories":["/private/dynamic","/private/another-root"],
					"offset":0,
					"hasMore":true,
					"entries":[
						{"name":"child","path":"/private/dynamic/child","isDirectory":true},
						{"name":"a\\b","path":"/private/dynamic/a\\b","isDirectory":true}
					]
				})
				.to_string()
				.into(),
			))
			.await
			.expect("return directory listing");
		let listing = test_receive_json(&mut owner_socket).await;
		assert_eq!(listing["type"], "launch_directory_result");
		assert_eq!(listing["path"], "/private/dynamic");
		assert_eq!(
			listing["startingDirectories"],
			json!(["/private/dynamic", "/private/another-root"])
		);
		assert_eq!(listing["offset"], 0);
		assert_eq!(listing["hasMore"], true);
		assert_eq!(listing["entries"][0]["path"], "/private/dynamic/child");
		assert_eq!(listing["entries"][1]["name"], "a\\b");
		assert!(
			tokio::time::timeout(Duration::from_millis(30), guest_socket.next())
				.await
				.is_err(),
			"directory paths must only reach the owner requester"
		);

		owner_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"launch_directory_request",
					"id":"owner-directory-list-next",
					"computerId":computer_id,
					"action":"list",
					"path":"/private/dynamic",
					"offset":1
				})
				.to_string()
				.into(),
			))
			.await
			.expect("request next directory page");
		assert_eq!(test_receive_json(&mut desktop_socket).await["payload"]["offset"], 1);
		desktop_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"launch_directory_result",
					"requestId":"owner-directory-list-next",
					"computerId":computer_id,
					"action":"list",
					"state":"ok",
					"path":"/private/dynamic",
					"offset":1,
					"hasMore":false,
					"entries":[{"name":"last","path":"/private/dynamic/last","isDirectory":true}]
				})
				.to_string()
				.into(),
			))
			.await
			.expect("return next directory page");
		let next_listing = test_receive_json(&mut owner_socket).await;
		assert_eq!(next_listing["offset"], 1);
		assert_eq!(next_listing["hasMore"], false);
		assert_eq!(next_listing["entries"][0]["name"], "last");

		owner_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"launch_directory_request",
					"id":"owner-directory-select",
					"computerId":computer_id,
					"action":"select",
					"path":"/private/dynamic"
				})
				.to_string()
				.into(),
			))
			.await
			.expect("select dynamic project");
		assert_eq!(test_receive_json(&mut desktop_socket).await["payload"]["action"], "select");
		let dynamic_models = std::iter::once("provider/model".to_owned())
			.chain((0..516).map(|index| format!("provider/dynamic-{index:03}")))
			.collect::<Vec<_>>();
		let final_model = "provider/dynamic-515";
		desktop_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"launch_directory_result",
					"requestId":"owner-directory-select",
					"computerId":computer_id,
					"action":"select",
					"state":"ok",
					"path":"/private/dynamic",
					"directoryId":"directory-opaque",
					"models":dynamic_models,
					"effortsByModel":{
						"provider/model":["low"],
						"provider/dynamic-515":["high"]
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("return selected directory");
		let selected = test_receive_json(&mut owner_socket).await;
		assert_eq!(selected["directoryId"], "directory-opaque");
		assert_eq!(selected["models"].as_array().map(Vec::len), Some(517));

		owner_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"launch_request",
					"id":"owner-dynamic-invalid-model",
					"computerId":computer_id,
					"directoryId":"directory-opaque",
					"model":"provider/not-allowed"
				})
				.to_string()
				.into(),
			))
			.await
			.expect("try invalid dynamic model");
		let invalid_model = test_receive_json(&mut owner_socket).await;
		assert_eq!(invalid_model["type"], "error");
		assert_eq!(invalid_model["code"], "stale_options");

		for (socket, request_id) in [
			(&mut owner_socket, "owner-instances-before-dynamic"),
			(&mut guest_socket, "guest-instances-before-dynamic"),
		] {
			socket
				.send(ClientMessage::Text(
					json!({"v":1,"type":"instances_get","id":request_id})
						.to_string()
						.into(),
				))
				.await
				.expect("watch instances before dynamic launch");
			assert_eq!(test_receive_json(socket).await["instances"], json!([]));
		}
		owner_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"launch_request",
					"id":"owner-dynamic-launch",
					"computerId":computer_id,
					"directoryId":"directory-opaque",
					"model":final_model,
					"effort":"high"
				})
				.to_string()
				.into(),
			))
			.await
			.expect("request dynamic launch");
		let launch = test_receive_json(&mut desktop_socket).await;
		assert_eq!(launch["type"], "launch_request");
		assert_eq!(launch["payload"]["directoryId"], "directory-opaque");
		assert!(launch["payload"].get("projectId").is_none());
		assert_eq!(launch["payload"]["model"], final_model);
		assert_eq!(launch["payload"]["effort"], "high");
		assert_eq!(test_receive_json(&mut owner_socket).await["type"], "launch_pending");
		let mut session_socket = test_connect(&url, &desktop_credential).await;
		session_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"register",
					"id":"register-dynamic-session",
					"instanceId":"dynamic-instance",
					"status":{
						"sessionId":"dynamic-session",
						"project":"dynamic",
						"title":"Dynamic session",
						"state":"idle"
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("register dynamically launched session");
		assert_eq!(test_receive_json(&mut session_socket).await["type"], "ok");
		let owner_instance = test_receive_json(&mut owner_socket).await;
		let guest_instance = test_receive_json(&mut guest_socket).await;
		assert_eq!(owner_instance["instance"]["status"]["project"], "dynamic");
		assert_eq!(guest_instance["instance"]["status"]["project"], "dynamic");
		assert!(!guest_instance.to_string().contains("/private/dynamic"));
		desktop_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"launch_result",
					"requestId":"owner-dynamic-launch",
					"state":"started",
					"directoryId":"directory-opaque",
					"sessionId":"dynamic-session",
					"instanceId":"dynamic-instance",
					"model":final_model,
					"effort":"high"
				})
				.to_string()
				.into(),
			))
			.await
			.expect("return dynamic launch result");
		let result = test_receive_json(&mut owner_socket).await;
		assert_eq!(result["type"], "launch_result");
		assert_eq!(result["state"], "started");
		assert_eq!(result["directoryId"], "directory-opaque");
		assert!(result.get("projectId").is_none());
		assert!(!result.to_string().contains("/private/dynamic"));

		guest_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"launch_directory_request",
					"id":"guest-directory-list",
					"computerId":computer_id,
					"action":"list"
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send guest directory request");
		let denied = test_receive_json(&mut guest_socket).await;
		assert_eq!(denied["type"], "error");
		assert_eq!(denied["code"], "not_owner");
		guest_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"launch_request",
					"id":"guest-dynamic-launch",
					"computerId":computer_id,
					"directoryId":"directory-opaque"
				})
				.to_string()
				.into(),
			))
			.await
			.expect("try to use an owner directory token");
		let guest_launch = test_receive_json(&mut guest_socket).await;
		assert_eq!(guest_launch["type"], "error");
		assert_eq!(guest_launch["code"], "not_owner");

		server.abort();
	}

	#[tokio::test]
	async fn desktop_remote_backend_uses_a_local_relay_for_instances_actions_and_open_control() {
		let root = tempfile::tempdir().expect("temporary store");
		let store = Arc::new(Store::open(&root.path().join("remote.sqlite3")).expect("open store"));
		let (activation_code, _) = store
			.issue_activation_code(1, 60_000)
			.expect("issue local activation code");
		let (host_credential, host_device) = store
			.activate(&activation_code, "Alice", DeviceKind::Desktop, "Host computer")
			.expect("activate host computer");
		let (_, owner_phone) = store
			.activate(&activation_code, "Alice", DeviceKind::Phone, "Owner phone")
			.expect("activate owner phone");
		let (pairing_code, ..) = store
			.begin_pairing(&host_device, "Host computer")
			.expect("begin host pairing");
		store
			.confirm_pairing(&owner_phone, &pairing_code)
			.expect("authorize host computer");

		let relay = Relay::new(store, None).expect("create local relay");
		let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
			.await
			.expect("bind local relay");
		let address = listener.local_addr().expect("local relay address");
		let app = Router::new()
			.route("/v1", get(websocket))
			.with_state(WsState {
				relay,
				heartbeat_interval: Duration::from_secs(60),
				heartbeat_timeout: Duration::from_secs(120),
			});
		let server = tokio::spawn(async move {
			axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
				.await
				.expect("serve local relay");
		});
		let url = format!("ws://{address}/v1");
		let mut host_socket = test_connect(&url, &host_credential).await;
		test_register_instance(&mut host_socket, "local-instance", "local-session").await;

		let backend_path = Path::new(env!("CARGO_MANIFEST_DIR"))
			.join("../../packages/coding-agent/src/desktop-remote/backend.ts")
			.canonicalize()
			.expect("desktop viewer backend exists");
		let backend_uri = Url::from_file_path(backend_path).expect("desktop backend file URL");
		let bun_root = root.path().join("bun");
		let home = bun_root.join("home");
		let config = bun_root.join("config");
		let runtime = bun_root.join("runtime");
		let temp = bun_root.join("tmp");
		for directory in [&home, &config, &runtime, &temp] {
			std::fs::create_dir_all(directory).expect("create isolated Bun directory");
			#[cfg(unix)]
			std::fs::set_permissions(directory, std::fs::Permissions::from_mode(0o700))
				.expect("restrict isolated Bun directory");
		}
		let script = include_str!("../tests/fixtures/desktop-remote-client.ts");
		let mut driver = Command::new("bun");
		driver
			.arg("--eval")
			.arg(script)
			.env_clear()
			.env("PATH", std::env::var("PATH").unwrap_or_default())
			.env("HOME", &home)
			.env("XDG_CONFIG_HOME", &config)
			.env("XDG_RUNTIME_DIR", &runtime)
			.env("TMPDIR", &temp)
			.env("CI", "1")
			.env("LANG", "C.UTF-8")
			.env("QT_QPA_PLATFORM", "offscreen")
			.env("OMP_REMOTE_TEST_CODE", activation_code)
			.env("OMP_REMOTE_TEST_URL", &url)
			.env("OMP_REMOTE_BACKEND", backend_uri.as_str())
			.stdin(Stdio::null())
			.stdout(Stdio::piped())
			.stderr(Stdio::inherit())
			.kill_on_drop(true);
		let mut driver = driver
			.spawn()
			.expect("launch isolated desktop viewer test driver");
		let mut script_output =
			BufReader::new(driver.stdout.take().expect("desktop viewer test stdout"));

		let ready = test_bun_step(&mut script_output).await;
		assert_eq!(
			ready["step"], "ready_subscribe",
			"Bun integration setup failed: {}",
			ready["message"]
		);
		assert_eq!(ready["sessionId"], "local-session");
		assert_eq!(ready["instanceId"], "local-instance");
		let subscribe = test_receive_json(&mut host_socket).await;
		assert_eq!(subscribe["type"], "request");
		assert_eq!(subscribe["payload"]["type"], "subscribe");
		assert_eq!(subscribe["payload"]["sessionId"], "local-session");
		let viewer_connection_id = subscribe["from"]["connectionId"]
			.as_str()
			.expect("desktop viewer connection ID");
		let subscribe_id = subscribe["payload"]["id"]
			.as_str()
			.expect("subscribe request ID");
		let status = json!({
			"sessionId":"local-session",
			"project":"/local/project",
			"title":"Local relay integration",
			"state":"idle"
		});
		test_host_deliver(
			&mut host_socket,
			viewer_connection_id,
			"snapshot-delivery",
			json!({
				"type":"snapshot",
				"sessionId":"local-session",
				"seq":0,
				"blocks":[],
				"agents":[],
				"todos":[],
				"rights":{"mode":"owner"},
				"status":status,
				"controlOpen":false
			}),
		)
		.await;
		test_host_deliver(
			&mut host_socket,
			viewer_connection_id,
			"subscribed-delivery",
			json!({
				"type":"subscribed",
				"id":subscribe_id,
				"sessionId":"local-session",
				"seq":0,
				"rights":{"mode":"owner"}
			}),
		)
		.await;
		let mut subscribed_result = test_bun_step(&mut script_output).await;
		while subscribed_result["step"] == "session_event" {
			subscribed_result = test_bun_step(&mut script_output).await;
		}
		assert_eq!(
			subscribed_result["step"], "subscribed",
			"desktop subscribe failed: {}",
			subscribed_result["message"]
		);
		assert_eq!(test_bun_step(&mut script_output).await["step"], "sending_action");

		let action = test_receive_json(&mut host_socket).await;
		assert_eq!(action["type"], "request");
		assert_eq!(action["payload"]["type"], "action");
		assert_eq!(action["payload"]["action"]["kind"], "send");
		assert_eq!(action["payload"]["action"]["text"], "local relay integration prompt");
		let action_id = action["payload"]["id"].as_str().expect("action request ID");
		test_host_deliver(
			&mut host_socket,
			viewer_connection_id,
			"action-ack",
			json!({"type":"ack","id":action_id,"accepted":true}),
		)
		.await;
		let mut action_result = test_bun_step(&mut script_output).await;
		while action_result["step"] == "session_event" {
			action_result = test_bun_step(&mut script_output).await;
		}
		assert_eq!(
			action_result["step"], "action_result",
			"desktop action failed: {}",
			action_result["message"]
		);

		let open_request = test_receive_json(&mut host_socket).await;
		assert_eq!(open_request["type"], "request");
		assert_eq!(open_request["payload"]["type"], "control_open");
		assert_eq!(open_request["payload"]["sessionId"], "local-session");
		assert_eq!(open_request["payload"]["open"], true);
		let open_id = open_request["payload"]["id"]
			.as_str()
			.expect("open request ID");
		test_host_deliver(
			&mut host_socket,
			viewer_connection_id,
			"open-ack",
			json!({"type":"ack","id":open_id,"accepted":true}),
		)
		.await;
		test_host_deliver(
			&mut host_socket,
			viewer_connection_id,
			"open-state",
			json!({"type":"control_state","sessionId":"local-session","open":true}),
		)
		.await;
		let mut open_result = test_bun_step(&mut script_output).await;
		while open_result["step"] == "session_event" {
			open_result = test_bun_step(&mut script_output).await;
		}
		assert_eq!(open_result["step"], "control_open_result");
		assert_eq!(open_result["open"], true);

		let close_request = test_receive_json(&mut host_socket).await;
		assert_eq!(close_request["type"], "request");
		assert_eq!(close_request["payload"]["type"], "control_open");
		assert_eq!(close_request["payload"]["sessionId"], "local-session");
		assert_eq!(close_request["payload"]["open"], false);
		let close_id = close_request["payload"]["id"]
			.as_str()
			.expect("close request ID");
		test_host_deliver(
			&mut host_socket,
			viewer_connection_id,
			"close-ack",
			json!({"type":"ack","id":close_id,"accepted":true}),
		)
		.await;
		test_host_deliver(
			&mut host_socket,
			viewer_connection_id,
			"close-state",
			json!({"type":"control_state","sessionId":"local-session","open":false}),
		)
		.await;
		let mut close_result = test_bun_step(&mut script_output).await;
		while close_result["step"] == "session_event" {
			close_result = test_bun_step(&mut script_output).await;
		}
		assert_eq!(close_result["step"], "control_open_result");
		assert_eq!(close_result["open"], false);
		assert_eq!(test_bun_step(&mut script_output).await["step"], "done");
		let exit = driver
			.wait()
			.await
			.expect("wait for desktop viewer test driver");
		assert!(exit.success(), "Bun desktop viewer integration failed: {exit}");
		server.abort();
	}

	#[tokio::test]
	async fn file_upload_and_btw_action_frames_route_over_an_isolated_local_websocket() {
		let root = tempfile::tempdir().expect("temporary store");
		let store = Arc::new(Store::open(&root.path().join("remote.sqlite3")).expect("open store"));
		let (activation_code, _) = store
			.issue_activation_code(1, 60_000)
			.expect("issue local activation code");
		let (host_credential, host_device) = store
			.activate(&activation_code, "Alice", DeviceKind::Desktop, "Host computer")
			.expect("activate host computer");
		let (phone_credential, phone) = store
			.activate(&activation_code, "Alice", DeviceKind::Phone, "Owner phone")
			.expect("activate owner phone");
		let (pairing_code, ..) = store
			.begin_pairing(&host_device, "Host computer")
			.expect("begin host pairing");
		store
			.confirm_pairing(&phone, &pairing_code)
			.expect("authorize host computer");

		let relay = Relay::new(store, None).expect("create local relay");
		let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
			.await
			.expect("bind local relay");
		let address = listener.local_addr().expect("local relay address");
		let app = Router::new()
			.route("/v1", get(websocket))
			.with_state(WsState {
				relay,
				heartbeat_interval: Duration::from_secs(60),
				heartbeat_timeout: Duration::from_secs(120),
			});
		let server = tokio::spawn(async move {
			axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
				.await
				.expect("serve local relay");
		});
		let url = format!("ws://{address}/v1");
		let mut host_socket = test_connect(&url, &host_credential).await;
		let mut phone_socket = test_connect(&url, &phone_credential).await;
		test_register_instance(&mut host_socket, "file-instance", "file-session").await;
		phone_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"file-instance",
					"payload":{
						"type":"subscribe",
						"id":"file-subscribe",
						"sessionId":"file-session"
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("subscribe phone to local session");
		let subscribe = test_receive_json(&mut host_socket).await;
		assert_eq!(subscribe["payload"]["type"], "subscribe");
		let phone_connection = subscribe["from"]["connectionId"]
			.as_str()
			.expect("phone connection ID");

		let begin = json!({
			"type":"file_begin",
			"id":"file-begin",
			"sessionId":"file-session",
			"mime":"application/octet-stream",
			"name":"report.bin",
			"size":1
		});
		phone_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"file-instance",
					"payload":begin
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send generic file begin");
		let forwarded = test_receive_json(&mut host_socket).await;
		assert_eq!(forwarded["payload"], begin);
		test_host_deliver(
			&mut host_socket,
			phone_connection,
			"file-upload-response",
			json!({
				"type":"file_upload",
				"id":"file-begin",
				"sessionId":"file-session",
				"transferId":"transfer-1",
				"nextOffset":0
			}),
		)
		.await;
		let response = test_receive_json(&mut phone_socket).await;
		assert_eq!(response["type"], "delivery");
		assert_eq!(response["payload"]["type"], "file_upload");
		assert_eq!(response["payload"]["nextOffset"], 0);

		let chunk = json!({
			"type":"file_chunk",
			"id":"file-chunk",
			"sessionId":"file-session",
			"transferId":"transfer-1",
			"offset":0,
			"data":"YQ=="
		});
		phone_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"file-instance",
					"payload":chunk
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send generic file chunk");
		let forwarded = test_receive_json(&mut host_socket).await;
		assert_eq!(forwarded["payload"], chunk);
		test_host_deliver(
			&mut host_socket,
			phone_connection,
			"file-chunk-response",
			json!({
				"type":"file_upload",
				"id":"file-chunk",
				"sessionId":"file-session",
				"transferId":"transfer-1",
				"nextOffset":1
			}),
		)
		.await;
		let response = test_receive_json(&mut phone_socket).await;
		assert_eq!(response["payload"]["type"], "file_upload");
		assert_eq!(response["payload"]["nextOffset"], 1);

		let action = json!({
			"type":"action",
			"id":"file-action",
			"sessionId":"file-session",
			"action":{
				"kind":"send",
				"text":"Please inspect this file.",
				"files":[{"transferId":"transfer-1"}]
			}
		});
		phone_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"file-instance",
					"payload":action
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send action with file reference");
		let forwarded = test_receive_json(&mut host_socket).await;
		assert_eq!(forwarded["payload"], action);

		for (id, btw_action) in [
			("btw-history", json!({"kind":"btw","operation":"history"})),
			(
				"btw-ask",
				json!({
					"kind":"btw",
					"operation":"ask",
					"operationId":"btw-op-1",
					"question":"What does this file contain?",
					"images":[{"transferId":"transfer-1"}]
				}),
			),
			(
				"btw-follow-up",
				json!({
					"kind":"btw",
					"operation":"follow_up",
					"operationId":"btw-op-2",
					"topicId":"topic-1",
					"question":"Could you clarify the second section?",
					"images":[{"transferId":"transfer-1"}]
				}),
			),
			(
				"btw-cancel",
				json!({
					"kind":"btw",
					"operation":"cancel",
					"operationId":"btw-op-3",
					"topicId":"topic-1"
				}),
			),
		] {
			let payload = json!({
				"type":"action",
				"id":id,
				"sessionId":"file-session",
				"action":btw_action
			});
			phone_socket
				.send(ClientMessage::Text(
					json!({
						"v":1,
						"type":"send",
						"instanceId":"file-instance",
						"payload":payload
					})
					.to_string()
					.into(),
				))
				.await
				.expect("send BTW action");
			let forwarded = test_receive_json(&mut host_socket).await;
			assert_eq!(forwarded["payload"], payload);
		}

		phone_socket
			.send(ClientMessage::Text(
				json!({
					"v":1,
					"type":"send",
					"instanceId":"file-instance",
					"payload":{
						"type":"action",
						"id":"btw-invalid",
						"sessionId":"file-session",
						"action":{
							"kind":"btw",
							"operation":"ask",
							"operationId":"btw-op-invalid",
							"question":"question",
							"images":[{"transferId":"transfer-1","data":"inline"}]
						}
					}
				})
				.to_string()
				.into(),
			))
			.await
			.expect("send invalid BTW action");
		let error = test_receive_json(&mut phone_socket).await;
		assert_eq!(error["type"], "error");
		assert_eq!(error["id"], "btw-invalid");
		assert_eq!(error["code"], "invalid_payload");

		server.abort();
	}

	#[tokio::test]
	async fn identity_rename_updates_live_devices_and_instance_snapshots_without_disconnect() {
		let root = tempfile::tempdir().expect("temporary store");
		let store = Arc::new(Store::open(&root.path().join("remote.sqlite3")).expect("open store"));
		let (code, _) = store
			.issue_activation_code(1, 60_000)
			.expect("issue identity code");
		let (phone_credential, phone) = store
			.activate(&code, "Alice", DeviceKind::Phone, "Phone")
			.expect("activate first phone");
		let (desktop_credential, desktop) = store
			.activate_with_optional_name(&code, None, DeviceKind::Desktop, "Computer")
			.expect("activate desktop");
		let (second_phone_credential, _second_phone) = store
			.activate_with_optional_name(&code, None, DeviceKind::Phone, "Second phone")
			.expect("activate second phone");
		let (pairing_code, ..) = store
			.begin_pairing(&desktop, "Computer")
			.expect("begin pairing");
		store
			.confirm_pairing(&phone, &pairing_code)
			.expect("confirm pairing");
		let relay = Relay::new(store.clone(), None).expect("create relay");
		let registered_desktop = store
			.authenticate(&desktop_credential)
			.expect("authenticate desktop");
		let computer_id = registered_desktop
			.computer
			.as_ref()
			.expect("paired desktop")
			.computer_id
			.clone();
		assert!(
			registered_desktop
				.computer
				.as_ref()
				.is_some_and(|computer| computer.enabled)
		);
		let mut desktop_receiver = register_test_connection(&relay, "desktop", registered_desktop);
		let registered_phone = store
			.authenticate(&phone_credential)
			.expect("authenticate phone");
		let mut phone_receiver = register_test_connection(&relay, "phone", registered_phone);
		let registered_second_phone = store
			.authenticate(&second_phone_credential)
			.expect("authenticate second phone");
		let mut second_phone_receiver =
			register_test_connection(&relay, "second-phone", registered_second_phone);

		let status = json!({
			"sessionId":"session",
			"project":"project",
			"title":"Title",
			"state":"idle"
		});
		relay
			.register_instance("desktop", "instance", status)
			.expect("register desktop instance");
		{
			let mut state = relay.state.lock().expect("lock relay state");
			state
				.connections
				.get_mut("phone")
				.expect("phone connection")
				.watching_instances = true;
			state
				.connections
				.get_mut("second-phone")
				.expect("second phone connection")
				.watching_instances = true;
		}

		let id = json!("rename-request");
		handle_identity_rename(&relay, "phone", &json!({"name":"cryptocho"}), Some(&id))
			.expect("rename through authenticated phone");

		assert_eq!(
			queued_json(&mut phone_receiver),
			json!({
				"v":1,
				"type":"identity_renamed",
				"id":"rename-request",
				"identityId":phone.identity_id,
				"name":"cryptocho"
			})
		);
		assert_eq!(
			queued_json(&mut phone_receiver),
			json!({
				"v":1,
				"type":"identity_updated",
				"identityId":phone.identity_id,
				"name":"cryptocho"
			})
		);
		assert_eq!(
			queued_json(&mut desktop_receiver),
			json!({
				"v":1,
				"type":"identity_updated",
				"identityId":phone.identity_id,
				"name":"cryptocho"
			})
		);
		assert_eq!(
			queued_json(&mut second_phone_receiver),
			json!({
				"v":1,
				"type":"identity_updated",
				"identityId":phone.identity_id,
				"name":"cryptocho"
			})
		);
		let instance_update = queued_json(&mut phone_receiver);
		assert_eq!(instance_update["type"], "instance");
		assert_eq!(instance_update["instance"]["ownerName"], "cryptocho");
		let second_instance_update = queued_json(&mut second_phone_receiver);
		assert_eq!(second_instance_update["instance"]["ownerName"], "cryptocho");

		let state = relay.state.lock().expect("lock relay state");
		assert_eq!(state.connections.len(), 3);
		assert_eq!(state.connections["desktop"].device.name, "cryptocho");
		assert_eq!(state.connections["phone"].device.name, "cryptocho");
		assert_eq!(state.connections["second-phone"].device.name, "cryptocho");
		assert_eq!(
			state.connections["desktop"]
				.device
				.computer
				.as_ref()
				.map(|computer| computer.computer_id.as_str()),
			Some(computer_id.as_str())
		);
		assert!(state.connections["phone"].watching_instances);
		assert!(state.instances["instance"].online);
		assert_eq!(state.instances["instance"].owner_name, "cryptocho");
	}

	#[tokio::test]
	async fn reports_are_read_only_and_private_without_a_session_subscription() {
		let root = tempfile::tempdir().expect("temporary store");
		let store = Arc::new(Store::open(&root.path().join("remote.sqlite3")).expect("open store"));
		let (code, _) = store
			.issue_activation_code(1, 60_000)
			.expect("issue identity code");
		let (desktop_credential, desktop) = store
			.activate(&code, "Alice", DeviceKind::Desktop, "Computer")
			.expect("activate computer");
		let (phone_credential, phone) = store
			.activate(&code, "Alice", DeviceKind::Phone, "Phone")
			.expect("activate phone");
		let (second_phone_credential, _second_phone) = store
			.activate(&code, "Alice", DeviceKind::Phone, "Second phone")
			.expect("activate second phone");
		let (pairing_code, ..) = store
			.begin_pairing(&desktop, "Computer")
			.expect("begin pairing");
		store
			.confirm_pairing(&phone, &pairing_code)
			.expect("confirm pairing");
		let (other_code, _) = store
			.issue_activation_code(2, 60_000)
			.expect("issue another identity code");
		let (other_phone_credential, _other_phone) = store
			.activate(&other_code, "Bob", DeviceKind::Phone, "Other phone")
			.expect("activate other identity");
		let desktop = store
			.authenticate(&desktop_credential)
			.expect("authenticate desktop");
		let phone = store
			.authenticate(&phone_credential)
			.expect("authenticate phone");
		let second_phone = store
			.authenticate(&second_phone_credential)
			.expect("authenticate second phone");
		let other_phone = store
			.authenticate(&other_phone_credential)
			.expect("authenticate other phone");
		let other_identity = other_phone.identity_id.clone();
		assert_ne!(other_phone.identity_id, desktop.identity_id);
		let computer_id = desktop
			.computer
			.as_ref()
			.expect("paired computer")
			.computer_id
			.clone();
		let owner_id = desktop.identity_id.clone();
		let relay = Relay::new(store, None).expect("create relay");
		let mut desktop_receiver = register_test_connection(&relay, "desktop", desktop);
		let mut owner_receiver = register_test_connection(&relay, "owner-phone", phone);
		let mut second_owner_receiver =
			register_test_connection(&relay, "second-owner-phone", second_phone);
		let mut other_receiver = register_test_connection(&relay, "other-phone", other_phone);
		relay
			.register_instance(
				"desktop",
				"instance",
				json!({"sessionId":"session","project":"project","title":"Title","state":"idle"}),
			)
			.expect("register desktop instance");

		let owner_request_id = Uuid::new_v4().to_string();
		let owner_request = json!({
			"type":"report",
			"id":owner_request_id,
			"computerId":computer_id,
			"instanceId":"instance",
			"report":"usage"
		});
		handle_send(&relay, "owner-phone", &json!({"instanceId":"instance","payload":owner_request}))
			.expect("route owner report");
		let routed = queued_json(&mut desktop_receiver);
		assert_eq!(routed["type"], "request");
		assert_eq!(routed["from"]["connectionId"], "owner-phone");
		assert_eq!(routed["from"]["identityId"], owner_id);
		assert_eq!(routed["payload"]["type"], "report");
		assert!(routed["payload"].get("sessionId").is_none());
		assert!(
			relay
				.get_client("owner-phone")
				.expect("owner connection")
				.subscription
				.is_none()
		);
		assert_eq!(
			relay
				.route_request(
					"owner-phone",
					"instance",
					json!({
						"type":"action",
						"id":owner_request_id,
						"sessionId":"session",
						"action":{"kind":"send","text":"not forwarded"}
					})
				)
				.expect_err("a concurrent session request cannot reuse a report ID"),
			"duplicate_request"
		);

		let second_request_id = Uuid::new_v4().to_string();
		handle_send(
			&relay,
			"second-owner-phone",
			&json!({
				"instanceId":"instance",
				"payload":{
					"type":"report",
					"id":second_request_id,
					"computerId":computer_id,
					"instanceId":"instance",
					"report":"dashboard"
				}
			}),
		)
		.expect("route report from another same-identity phone");
		queued_json(&mut desktop_receiver);

		let second_response = json!({
			"type":"report",
			"id":second_request_id,
			"instanceId":"instance",
			"report":"dashboard",
			"data":{"range":"24h"}
		});
		assert_eq!(
			relay
				.deliver("desktop", "owner-phone", second_response.clone())
				.expect_err("response cannot move to a different phone connection"),
			"request_not_found"
		);
		let desktop_delivery_id = json!("desktop-delivery-1");
		handle_deliver(
			&relay,
			"desktop",
			&json!({"to":"second-owner-phone","payload":second_response}),
			Some(&desktop_delivery_id),
		)
		.expect("unicast to exact requesting connection");
		let delivered = queued_json(&mut second_owner_receiver);
		assert_eq!(delivered["type"], "delivery");
		assert_eq!(delivered["instanceId"], "instance");
		assert_eq!(delivered["payload"]["id"], second_request_id);
		assert_eq!(queued_json(&mut desktop_receiver)["type"], "ok");
		assert!(owner_receiver.try_recv().is_err());

		let owner_response = json!({
			"type":"report",
			"id":owner_request_id,
			"instanceId":"instance",
			"report":"usage",
			"data":{"providers":[]}
		});
		handle_deliver(
			&relay,
			"desktop",
			&json!({"to":"owner-phone","payload":owner_response}),
			Some(&desktop_delivery_id),
		)
		.expect("unicast without session subscription");
		assert_eq!(queued_json(&mut owner_receiver)["type"], "delivery");
		assert_eq!(queued_json(&mut desktop_receiver)["type"], "ok");

		let report_error_id = Uuid::new_v4().to_string();
		handle_send(
			&relay,
			"second-owner-phone",
			&json!({
				"instanceId":"instance",
				"payload":{
					"type":"report",
					"id":report_error_id,
					"computerId":computer_id,
					"instanceId":"instance",
					"report":"usage"
				}
			}),
		)
		.expect("route report that will return an error");
		queued_json(&mut desktop_receiver);
		let report_error = json!({
			"type":"error",
			"id":report_error_id,
			"code":"report_unavailable",
			"message":"Report data is unavailable"
		});
		handle_deliver(
			&relay,
			"desktop",
			&json!({"to":"second-owner-phone","payload":report_error.clone()}),
			Some(&desktop_delivery_id),
		)
		.expect("unicast correlated report error");
		let delivered_error = queued_json(&mut second_owner_receiver);
		assert_eq!(delivered_error["payload"]["id"], report_error_id);
		assert_eq!(delivered_error["payload"]["code"], "report_unavailable");
		assert_eq!(queued_json(&mut desktop_receiver)["type"], "ok");
		assert_eq!(
			relay
				.deliver("desktop", "second-owner-phone", report_error)
				.expect_err("late duplicate report error is dropped"),
			"request_not_found"
		);

		let other_identity_id = Uuid::new_v4().to_string();
		handle_send(
			&relay,
			"other-phone",
			&json!({
				"instanceId":"instance",
				"payload":{
					"type":"report",
					"id":other_identity_id,
					"computerId":computer_id,
					"instanceId":"instance",
					"report":"usage"
				}
			}),
		)
		.expect("route read-only report from another identity");
		let routed_other = queued_json(&mut desktop_receiver);
		assert_eq!(routed_other["type"], "request");
		assert_eq!(routed_other["from"]["identityId"], other_identity);
		assert_eq!(routed_other["payload"]["type"], "report");
		assert!(routed_other["payload"].get("sessionId").is_none());
		assert!(
			relay
				.get_client("other-phone")
				.expect("other phone connection")
				.subscription
				.is_none()
		);
		let other_response = json!({
			"type":"report",
			"id":other_identity_id,
			"instanceId":"instance",
			"report":"usage",
			"data":{"providers":[]}
		});
		assert_eq!(
			relay
				.deliver("desktop", "owner-phone", other_response.clone())
				.expect_err("a private report cannot move to another phone"),
			"request_not_found"
		);
		handle_deliver(
			&relay,
			"desktop",
			&json!({"to":"other-phone","payload":other_response}),
			Some(&desktop_delivery_id),
		)
		.expect("return read-only report only to the requesting identity");
		assert_eq!(queued_json(&mut other_receiver)["payload"]["id"], other_identity_id);
		assert_eq!(queued_json(&mut desktop_receiver)["type"], "ok");
		assert_eq!(
			relay
				.route_request(
					"other-phone",
					"instance",
					json!({
						"type":"action",
						"id":Uuid::new_v4().to_string(),
						"sessionId":"session",
						"action":{"kind":"send","text":"not forwarded"}
					})
				)
				.expect_err("report access does not grant session control"),
			"not_subscribed"
		);
		assert!(desktop_receiver.try_recv().is_err());

		let wrong_computer_id = Uuid::new_v4().to_string();
		handle_send(
			&relay,
			"owner-phone",
			&json!({
				"instanceId":"instance",
				"payload":{
					"type":"report",
					"id":wrong_computer_id,
					"computerId":"wrong-computer",
					"instanceId":"instance",
					"report":"usage"
				}
			}),
		)
		.expect("reject a computer not selected for the instance");
		let error = queued_json(&mut owner_receiver);
		assert_eq!(error["id"], wrong_computer_id);
		assert_eq!(error["code"], "wrong_computer");

		let invalid_range_id = Uuid::new_v4().to_string();
		handle_send(
			&relay,
			"owner-phone",
			&json!({
				"instanceId":"instance",
				"payload":{
					"type":"report",
					"id":invalid_range_id,
					"computerId":computer_id,
					"instanceId":"instance",
					"report":"usage",
					"range":"24h"
				}
			}),
		)
		.expect("reject a usage range");
		let error = queued_json(&mut owner_receiver);
		assert_eq!(error["id"], invalid_range_id);
		assert_eq!(error["code"], "invalid_range");
		assert!(desktop_receiver.try_recv().is_err());

		let denied_reset_id = Uuid::new_v4().to_string();
		let denied_reset_payload = json!({
			"type":"quota_reset",
			"id":denied_reset_id,
			"computerId":computer_id,
			"instanceId":"instance",
			"action":"list"
		});
		assert!(validate_routed_request(&denied_reset_payload));
		assert_eq!(
			relay
				.route_request("other-phone", "instance", denied_reset_payload.clone())
				.expect_err("a non-owner cannot route a quota reset"),
			"owner_required"
		);
		handle_send(
			&relay,
			"other-phone",
			&json!({
				"instanceId":"instance",
				"payload":denied_reset_payload
			}),
		)
		.expect("reject a non-owner quota reset request");
		let error = queued_json(&mut other_receiver);
		assert_eq!(error["id"], denied_reset_id);
		assert_eq!(error["code"], "owner_required");
		assert!(desktop_receiver.try_recv().is_err());

		let wrong_reset_computer_id = Uuid::new_v4().to_string();
		handle_send(
			&relay,
			"owner-phone",
			&json!({
				"instanceId":"instance",
				"payload":{
					"type":"quota_reset",
					"id":wrong_reset_computer_id,
					"computerId":"wrong-computer",
					"instanceId":"instance",
					"action":"list"
				}
			}),
		)
		.expect("reject an owner reset request for another computer");
		let error = queued_json(&mut owner_receiver);
		assert_eq!(error["id"], wrong_reset_computer_id);
		assert_eq!(error["code"], "wrong_computer");
		assert!(desktop_receiver.try_recv().is_err());

		let reset_list_id = Uuid::new_v4().to_string();
		handle_send(
			&relay,
			"owner-phone",
			&json!({
				"instanceId":"instance",
				"payload":{
					"type":"quota_reset",
					"id":reset_list_id,
					"computerId":computer_id,
					"instanceId":"instance",
					"action":"list"
				}
			}),
		)
		.expect("route owner quota reset listing without session control");
		let reset_list = queued_json(&mut desktop_receiver);
		assert_eq!(reset_list["payload"]["type"], "quota_reset");
		assert_eq!(reset_list["from"]["identityId"], owner_id);
		assert!(
			relay
				.get_client("owner-phone")
				.expect("owner phone")
				.subscription
				.is_none()
		);
		let invalid_reset_reply = json!({
			"type":"quota_reset",
			"id":reset_list_id,
			"instanceId":"instance",
			"action":"list",
			"options":[{
				"provider":"openai-codex",
				"providerLabel":"Codex",
				"label":"account",
				"availableCount":1,
				"redeemableCount":1,
				"active":true,
				"credential":"must-not-cross-relay"
			}]
		});
		assert_eq!(
			relay
				.deliver("desktop", "owner-phone", invalid_reset_reply)
				.expect_err("the relay does not accept credential fields in a reset listing"),
			"invalid_payload"
		);
		let reset_list_reply = json!({
			"type":"quota_reset",
			"id":reset_list_id,
			"instanceId":"instance",
			"action":"list",
			"options":[{
				"selectionId":"opaque-selection",
				"provider":"openai-codex",
				"providerLabel":"Codex",
				"label":"账".repeat(85),
				"availableCount":1,
				"redeemableCount":1,
				"active":true
			}]
		});
		handle_deliver(
			&relay,
			"desktop",
			&json!({"to":"owner-phone","payload":reset_list_reply}),
			Some(&desktop_delivery_id),
		)
		.expect("return a bounded reset listing to its requester");
		let delivered_reset_list = queued_json(&mut owner_receiver);
		assert_eq!(delivered_reset_list["payload"]["options"][0]["selectionId"], "opaque-selection");
		assert_eq!(delivered_reset_list["payload"]["options"][0]["label"], "账".repeat(85));
		queued_json(&mut desktop_receiver);

		let reset_redeem_id = Uuid::new_v4().to_string();
		handle_send(
			&relay,
			"owner-phone",
			&json!({
				"instanceId":"instance",
				"payload":{
					"type":"quota_reset",
					"id":reset_redeem_id,
					"computerId":computer_id,
					"instanceId":"instance",
					"action":"redeem",
					"selectionId":"opaque-selection"
				}
			}),
		)
		.expect("route a confirmed owner reset redemption");
		queued_json(&mut desktop_receiver);
		let reset_redeem_reply = json!({
			"type":"quota_reset",
			"id":reset_redeem_id,
			"instanceId":"instance",
			"action":"redeem",
			"ok":true,
			"code":"reset"
		});
		handle_deliver(
			&relay,
			"desktop",
			&json!({"to":"owner-phone","payload":reset_redeem_reply}),
			Some(&desktop_delivery_id),
		)
		.expect("return a redemption result to its requester");
		assert_eq!(queued_json(&mut owner_receiver)["payload"]["code"], "reset");
		queued_json(&mut desktop_receiver);

		let stale_id = Uuid::new_v4().to_string();
		handle_send(
			&relay,
			"owner-phone",
			&json!({
				"instanceId":"instance",
				"payload":{
					"type":"report",
					"id":stale_id,
					"computerId":computer_id,
					"instanceId":"instance",
					"report":"dashboard"
				}
			}),
		)
		.expect("route report before disconnect");
		queued_json(&mut desktop_receiver);
		let reconnected_device = relay
			.get_client("owner-phone")
			.expect("active phone")
			.device;
		relay.remove_connection("owner-phone");
		let mut reconnected_receiver =
			register_test_connection(&relay, "owner-phone-reconnected", reconnected_device);
		assert_eq!(
			relay
				.deliver(
					"desktop",
					"owner-phone-reconnected",
					json!({
						"type":"report",
						"id":stale_id,
						"instanceId":"instance",
						"report":"dashboard",
						"data":{}
					})
				)
				.expect_err("old response cannot cross into a new connection"),
			"request_not_found"
		);
		assert!(reconnected_receiver.try_recv().is_err());

		let too_large_id = Uuid::new_v4().to_string();
		handle_send(
			&relay,
			"owner-phone-reconnected",
			&json!({
				"instanceId":"instance",
				"payload":{
					"type":"report",
					"id":too_large_id,
					"computerId":computer_id,
					"instanceId":"instance",
					"report":"dashboard"
				}
			}),
		)
		.expect("route bounded report");
		queued_json(&mut desktop_receiver);
		handle_deliver(
			&relay,
			"desktop",
			&json!({
				"to":"owner-phone-reconnected",
				"payload":{
					"type":"report",
					"id":too_large_id,
					"instanceId":"instance",
					"report":"dashboard",
					"data":{"large":"x".repeat(MAX_REPORT_RESPONSE_BYTES)}
				}
			}),
			Some(&desktop_delivery_id),
		)
		.expect("replace oversized report with a private error");
		let oversized_error = queued_json(&mut reconnected_receiver);
		assert_eq!(oversized_error["payload"]["code"], "report_too_large");
		assert_eq!(oversized_error["payload"]["id"], too_large_id);

		relay.remove_connection("desktop");
		let offline_report_id = Uuid::new_v4().to_string();
		assert_eq!(
			relay
				.route_request(
					"owner-phone-reconnected",
					"instance",
					json!({
						"type":"report",
						"id":offline_report_id,
						"computerId":computer_id,
						"instanceId":"instance",
						"report":"usage"
					})
				)
				.expect_err("offline computers cannot serve reports"),
			"instance_offline"
		);
	}

	#[test]
	fn unifiedpush_accepts_only_same_origin_android_topic_endpoints() {
		let origin = Url::parse("https://ntfy.example").expect("valid origin");
		let topic = "upAbCdEf012345";
		assert_eq!(
			validate_push_endpoint(&origin, &format!("https://ntfy.example/{topic}")),
			Some(topic.to_owned())
		);
		assert_eq!(
			validate_push_endpoint(&origin, &format!("https://ntfy.example/{topic}?up=1")),
			Some(topic.to_owned())
		);
		let push = push_url(&origin, &PushTarget {
			device_id: "phone".to_owned(),
			topic:     topic.to_owned(),
		})
		.expect("compose push URL");
		assert_eq!(push.as_str(), format!("https://ntfy.example/{topic}"));
		for endpoint in [
			"https://evil.example/upAbCdEf012345",
			"https://ntfy.example/upAbCdEf01234",
			"https://ntfy.example/upAbCdEf012345/extra",
			"https://ntfy.example/upAbCdEf012345?up=1&x=2",
			"https://ntfy.example/upAbCdEf012345?up=0",
			"https://ntfy.example:8443/upAbCdEf012345",
			"https://user@ntfy.example/upAbCdEf012345",
			"http://ntfy.example/upAbCdEf012345",
			"https://ntfy.example/upAbCdEf012345#fragment",
		] {
			assert!(validate_push_endpoint(&origin, endpoint).is_none(), "{endpoint}");
		}
	}

	#[test]
	fn connected_phone_uses_websocket_instead_of_duplicate_push() {
		let origin = Url::parse("https://ntfy.example").expect("valid origin");
		let targets = [
			PushTarget {
				device_id: "online-phone".to_owned(),
				topic:     "upAbCdEf012345".to_owned(),
			},
			PushTarget {
				device_id: "offline-phone".to_owned(),
				topic:     "upZyXwVu987654".to_owned(),
			},
		];
		let online = HashSet::from(["online-phone".to_owned()]);
		let urls = push_urls_for_offline(&origin, &targets, &online);
		assert_eq!(urls.iter().map(Url::as_str).collect::<Vec<_>>(), vec![
			"https://ntfy.example/upZyXwVu987654"
		]);
	}

	#[test]
	fn actions_reference_uploaded_images_without_inline_bytes() {
		let mut payload = json!({
			"action":{
				"kind":"send",
				"text":"hello",
				"images":[{"transferId":"transfer-1"}]
			}
		});
		assert!(validate_action_payload(&payload));
		payload["action"]["images"][0]["data"] = Value::String("inline base64".to_owned());
		assert!(!validate_action_payload(&payload));
	}

	#[test]
	fn set_imagine_action_uses_a_strict_typed_envelope() {
		for enabled in [true, false] {
			assert!(validate_routed_request(&json!({
				"type":"action",
				"id":"imagine",
				"sessionId":"session",
				"action":{"kind":"set_imagine","enabled":enabled}
			})));
		}
		for action in [
			json!({"kind":"set_imagine"}),
			json!({"kind":"set_imagine","enabled":"true"}),
			json!({"kind":"set_imagine","enabled":true,"command":"anything"}),
		] {
			assert!(!validate_routed_request(&json!({
				"type":"action",
				"id":"imagine",
				"sessionId":"session",
				"action":action
			})));
		}
	}

	#[test]
	fn project_files_routes_validate_relative_paths_and_bounded_pages() {
		let request = json!({
			"type":"project_files",
			"id":"files-1",
			"sessionId":"session",
			"path":"src/中文 project",
			"cursor":"opaque-page-2"
		});
		assert!(validate_routed_request(&request));
		assert!(validate_routed_request(&json!({
			"type":"project_files",
			"id":"files-root",
			"sessionId":"session",
			"path":""
		})));
		for path in ["..", "../parent", "sub/..", "../../..", "src/../outside"] {
			assert!(
				validate_routed_request(&json!({
					"type":"project_files",
					"id":"files-parent",
					"sessionId":"session",
					"path":path
				})),
				"relative parent path should be accepted: {path}"
			);
		}
		for path in ["/etc", "src//file", "src/./file", r"src\file", "src/\0file"] {
			assert!(!validate_routed_request(&json!({
				"type":"project_files",
				"id":"files-invalid",
				"sessionId":"session",
				"path":path
			})));
		}
		let long_path = "x".repeat(MAX_PROJECT_FILE_PATH_BYTES + 1);
		assert!(!validate_routed_request(&json!({
			"type":"project_files",
			"id":"files-invalid",
			"sessionId":"session",
			"path":long_path
		})));
		assert!(!validate_routed_request(&json!({
			"type":"project_files",
			"id":"files-invalid",
			"sessionId":"session",
			"path":"src",
			"cursor":null
		})));
		assert!(!validate_routed_request(&json!({
			"type":"project_files",
			"id":"files-invalid",
			"sessionId":"session",
			"path":"src",
			"extra":true
		})));

		let result = json!({
			"type":"project_files_result",
			"id":"files-1",
			"sessionId":"session",
			"path":"src/../../..",
			"entries":[
				{"name":"..","directory":true},
				{"name":"nested dir","directory":true},
				{"name":"file.ts","directory":false}
			],
			"nextCursor":"opaque-page-3"
		});
		assert!(validate_response_payload(&result));
		for invalid in [
			json!({
				"type":"project_files_result",
				"id":"files-1",
				"sessionId":"session",
				"path":"src",
				"entries":[{"name":"..","directory":false}]
			}),
			json!({
				"type":"project_files_result",
				"id":"files-1",
				"sessionId":"session",
				"path":"src",
				"entries":[{"name":"..","directory":true},{"name":"..","directory":true}]
			}),
			json!({
				"type":"project_files_result",
				"id":"files-1",
				"sessionId":"session",
				"path":"src",
				"entries":[{"name":"nested/file.ts","directory":true}]
			}),
			json!({
				"type":"project_files_result",
				"id":"files-1",
				"sessionId":"session",
				"path":"src",
				"entries":[{"name":"file.ts","directory":"false"}]
			}),
			json!({
				"type":"project_files_result",
				"id":"files-1",
				"sessionId":"session",
				"path":"src",
				"entries":[],
				"nextCursor":null
			}),
		] {
			assert!(!validate_response_payload(&invalid), "invalid result accepted: {invalid}");
		}
		let mut invalid_path_result = result.clone();
		invalid_path_result["path"] = json!("/etc");
		assert!(!validate_response_payload(&invalid_path_result));
		invalid_path_result["path"] = json!("src/\0file");
		assert!(!validate_response_payload(&invalid_path_result));
		invalid_path_result["path"] = json!(long_path);
		assert!(!validate_response_payload(&invalid_path_result));
	}

	#[test]
	fn resume_session_routes_keep_paths_off_the_wire_and_bound_owner_picker_pages() {
		let list_request = json!({
			"type":"resume_sessions",
			"id":"resume-list",
			"sessionId":"active-session",
			"cursor":"100"
		});
		assert!(validate_routed_request(&list_request));
		assert!(is_request_type("resume_sessions"));
		assert!(validate_routed_request(&json!({
			"type":"resume_session",
			"id":"resume-select",
			"sessionId":"active-session",
			"targetSessionId":"saved-session-id"
		})));
		assert!(is_request_type("resume_session"));

		for invalid in [
			json!({
				"type":"resume_sessions",
				"id":"resume-list",
				"sessionId":"active-session",
				"path":"/project"
			}),
			json!({
				"type":"resume_sessions",
				"id":"resume-list",
				"sessionId":"active-session",
				"cursor":"../outside"
			}),
			json!({
				"type":"resume_session",
				"id":"resume-select",
				"sessionId":"active-session",
				"targetSessionId":"saved-session-id",
				"path":"/project/session.jsonl"
			}),
		] {
			assert!(!validate_routed_request(&invalid), "invalid resume request accepted: {invalid}");
		}

		let result = json!({
			"type":"resume_sessions",
			"id":"resume-list",
			"sessionId":"active-session",
			"sessions":[{
				"id":"saved-session-id",
				"modifiedAt":1_800_000_000_000_u64,
				"title":"已保存会话",
				"preview":"用户摘要"
			}],
			"nextCursor":"100"
		});
		assert!(validate_response_payload(&result));
		for invalid in [
			json!({
				"type":"resume_sessions",
				"id":"resume-list",
				"sessionId":"active-session",
				"sessions":[{
					"id":"saved-session-id",
					"modifiedAt":1_800_000_000_000_u64,
					"title":"已保存会话",
					"preview":"用户摘要",
					"path":"/private/session.jsonl"
				}]
			}),
			json!({
				"type":"resume_sessions",
				"id":"resume-list",
				"sessionId":"active-session",
				"sessions":[],
				"nextCursor":"../outside"
			}),
		] {
			assert!(!validate_response_payload(&invalid), "invalid resume result accepted: {invalid}");
		}
	}

	#[test]
	fn remote_session_actions_validate_the_v1_wire_fields() {
		let too_many_btw_images = Value::Array(
			(0..=MAX_BTW_IMAGE_REFERENCES)
				.map(|_| json!({"transferId":"upload-1"}))
				.collect(),
		);
		let too_long_btw_question = "x".repeat(MAX_BTW_QUESTION_BYTES + 1);
		for action in [
			json!({"kind":"btw","operation":"history"}),
			json!({"kind":"btw","operation":"ask","operationId":"op-1","question":"?question","images":[{"transferId":"upload-1"}]}),
			json!({"kind":"btw","operation":"follow_up","operationId":"op-2","question":"follow-up","topicId":"topic-1","images":[{"transferId":"upload-2"}]}),
			json!({"kind":"btw","operation":"cancel","operationId":"op-3","topicId":"topic-1"}),
			json!({"kind":"compact","operationId":"op-4"}),
			json!({"kind":"compact","operationId":"op-5","mode":"default","focus":"focus"}),
			json!({"kind":"rewind","operation":"tree","operationId":"op-6"}),
			json!({"kind":"rewind","operation":"tree","operationId":"op-7","before":"point-1"}),
			json!({"kind":"rewind","operation":"select","operationId":"op-8","blockId":"block-1","pointId":"point-2","confirmed":true,"summarize":false}),
			json!({"kind":"rewind","operation":"select","operationId":"op-9","pointId":"point-3","confirmed":true,"summarize":true}),
			json!({"kind":"model","model":"provider/model"}),
			json!({"kind":"close_instance"}),
			json!({"kind":"global_fast"}),
			json!({"kind":"global_fast","enabled":true}),
			json!({"kind":"global_fast","enabled":false}),
			json!({"kind":"prompt_preset","preset":"default"}),
			json!({"kind":"prompt_preset","preset":format!("p{}", "x".repeat(255))}),
			json!({"kind":"goal","op":"set","objective":"Investigate the issue\nand propose a fix."}),
			json!({"kind":"goal","op":"pause"}),
			json!({"kind":"goal","op":"resume"}),
			json!({"kind":"goal","op":"drop","confirmed":true}),
		] {
			let payload = json!({
				"type":"action",
				"id":"request-1",
				"sessionId":"session-1",
				"action":action
			});
			assert!(validate_routed_request(&payload), "action payload should be accepted: {payload}");
		}

		for action in [
			json!({"kind":"btw","operation":"unknown","operationId":"op-1"}),
			json!({"kind":"btw","operation":"ask","question":"question"}),
			json!({"kind":"btw","operation":"ask","operationId":"op-2","question":"question","topicId":"topic-1"}),
			json!({"kind":"btw","operation":"follow_up","operationId":"op-3","question":"question"}),
			json!({"kind":"btw","operation":"cancel","operationId":"op-2"}),
			json!({"kind":"btw","operation":"cancel","operationId":"op-2","topicId":"topic-1","images":[{"transferId":"upload-1"}]}),
			json!({"kind":"btw","operation":"ask","operationId":"op-4","question":"question","images":[{"transferId":"upload-1","data":"inline"}]}),
			json!({"kind":"btw","operation":"ask","operationId":"op-5","question":too_long_btw_question}),
			json!({"kind":"btw","operation":"ask","operationId":"op-6","question":"question","images":too_many_btw_images}),
			json!({"kind":"compact"}),
			json!({"kind":"compact","operationId":"op-3","mode":false}),
			json!({"kind":"compact","operationId":"op-3","focus":false}),
			json!({"kind":"rewind","operation":"tree"}),
			json!({"kind":"rewind","operation":"tree","operationId":"op-4","before":false}),
			json!({"kind":"rewind","operation":"select","operationId":"op-4","blockId":"block-1","confirmed":true}),
			json!({"kind":"rewind","operation":"select","operationId":"op-4","blockId":"block-1","pointId":"point-1","confirmed":false}),
			json!({"kind":"rewind","operation":"select","operationId":"op-4","pointId":"point-1","confirmed":true,"blockId":false}),
			json!({"kind":"rewind","operation":"select","operationId":"op-4","pointId":"point-1","confirmed":true,"summarize":"yes"}),
			json!({"kind":"switch","model":"provider/model"}),
			json!({"kind":"close_instance","sessionId":"another-session"}),
			json!({"kind":"global_fast","enabled":null}),
			json!({"kind":"global_fast","enabled":"true"}),
			json!({"kind":"global_fast","enabled":1}),
			json!({"kind":"prompt_preset"}),
			json!({"kind":"prompt_preset","preset":null}),
			json!({"kind":"prompt_preset","preset":1}),
			json!({"kind":"prompt_preset","preset":""}),
			json!({"kind":"prompt_preset","preset":"x".repeat(257)}),
			json!({"kind":"goal","op":"set","objective":"   "}),
			json!({"kind":"goal","op":"set","objective":"x".repeat(16 * 1024 + 1)}),
			json!({"kind":"goal","op":"pause","objective":"extra fields are rejected"}),
			json!({"kind":"goal","op":"drop"}),
			json!({"kind":"goal","op":"drop","confirmed":false}),
			json!({"kind":"goal","op":"drop","confirmed":true,"extra":true}),
			json!({"kind":"goal","op":"unknown"}),
		] {
			let payload = json!({
				"type":"action",
				"id":"request-2",
				"sessionId":"session-1",
				"action":action
			});
			assert!(
				!validate_routed_request(&payload),
				"action payload should be rejected: {payload}"
			);
		}
	}

	#[test]
	fn generic_file_upload_frames_and_references_are_bounded() {
		use base64::Engine;

		let begin = json!({
			"type":"file_begin",
			"id":"file-begin",
			"sessionId":"session-1",
			"mime":"application/octet-stream",
			"name":"notes.txt",
			"size":MAX_FILE_BYTES
		});
		assert!(is_request_type("file_begin"));
		assert!(validate_routed_request(&begin));
		let mut empty_file = begin.clone();
		empty_file["size"] = Value::from(0);
		assert!(validate_routed_request(&empty_file));
		let mut long_name = begin.clone();
		long_name["name"] = Value::String("中".repeat(170));
		assert!(validate_routed_request(&long_name));
		long_name["name"] = Value::String("中".repeat(171));
		assert!(!validate_routed_request(&long_name));
		for invalid in [
			json!({
				"type":"file_begin",
				"id":"file-begin",
				"sessionId":"session-1",
				"mime":"",
				"name":"notes.txt",
				"size":1
			}),
			json!({
				"type":"file_begin",
				"id":"file-begin",
				"sessionId":"session-1",
				"mime":"text/plain; charset=utf-8",
				"name":"notes.txt",
				"size":1
			}),
			json!({
				"type":"file_begin",
				"id":"file-begin",
				"sessionId":"session-1",
				"mime":"application/octet-stream",
				"name":"../notes.txt",
				"size":1
			}),
			json!({
				"type":"file_begin",
				"id":"file-begin",
				"sessionId":"session-1",
				"mime":"application/octet-stream",
				"name":"bad\\name.txt",
				"size":1
			}),
			json!({
				"type":"file_begin",
				"id":"file-begin",
				"sessionId":"session-1",
				"mime":"application/octet-stream",
				"name":"bad\0name.txt",
				"size":1
			}),
			json!({
				"type":"file_begin",
				"id":"file-begin",
				"sessionId":"session-1",
				"mime":"application/octet-stream",
				"name":"notes.txt",
				"size":MAX_FILE_BYTES + 1
			}),
		] {
			assert!(!validate_routed_request(&invalid), "invalid file begin accepted: {invalid}");
		}

		let chunk = json!({
			"type":"file_chunk",
			"id":"file-chunk",
			"sessionId":"session-1",
			"transferId":"transfer-1",
			"offset":0,
			"data":base64::engine::general_purpose::STANDARD.encode(b"file bytes")
		});
		assert!(is_request_type("file_chunk"));
		assert!(validate_routed_request(&chunk));
		let oversized_data =
			base64::engine::general_purpose::STANDARD.encode(vec![0; MAX_IMAGE_CHUNK_BYTES + 1]);
		let mut invalid_chunk = chunk.clone();
		invalid_chunk["data"] = Value::String(oversized_data);
		assert!(!validate_routed_request(&invalid_chunk));
		invalid_chunk = chunk.clone();
		invalid_chunk["offset"] = Value::from(1);
		assert!(!validate_routed_request(&invalid_chunk));
		invalid_chunk = chunk.clone();
		invalid_chunk["unexpected"] = Value::Bool(true);
		assert!(!validate_routed_request(&invalid_chunk));

		let cancel = json!({
			"type":"file_cancel",
			"id":"file-cancel",
			"sessionId":"session-1",
			"transferId":"transfer-1"
		});
		assert!(is_request_type("file_cancel"));
		assert!(validate_routed_request(&cancel));
		let upload = json!({
			"type":"file_upload",
			"id":"file-begin",
			"sessionId":"session-1",
			"transferId":"transfer-1",
			"nextOffset":0
		});
		assert!(validate_response_payload(&upload));
		let mut invalid_upload = upload.clone();
		invalid_upload["nextOffset"] = Value::from(MAX_FILE_BYTES + 1);
		assert!(!validate_response_payload(&invalid_upload));
		invalid_upload = upload.clone();
		invalid_upload["path"] = Value::String("/tmp/file".to_owned());
		assert!(!validate_response_payload(&invalid_upload));

		let action = |kind: &str, count: usize| {
			json!({
				"type":"action",
				"id":"file-action",
				"sessionId":"session-1",
				"action":{
					"kind":kind,
					"text":"Review these files",
					"files":(0..count).map(|index| json!({"transferId":format!("file-{index}")})).collect::<Vec<_>>()
				}
			})
		};
		for kind in ["send", "steer", "queue"] {
			assert!(validate_routed_request(&action(kind, MAX_TRANSFER_REFERENCES)));
			assert!(!validate_routed_request(&action(kind, MAX_TRANSFER_REFERENCES + 1)));
		}
		let references = |prefix: &str, count: usize| {
			(0..count)
				.map(|index| json!({"transferId":format!("{prefix}-{index}")}))
				.collect::<Vec<_>>()
		};
		let mixed_action = |image_count: usize, file_count: usize| {
			json!({
				"type":"action",
				"id":"mixed-action",
				"sessionId":"session-1",
				"action":{
					"kind":"send",
					"text":"Review these files",
					"images":references("image", image_count),
					"files":references("file", file_count)
				}
			})
		};
		assert!(validate_routed_request(&mixed_action(16, 16)));
		assert!(!validate_routed_request(&mixed_action(17, 16)));
		assert!(!validate_routed_request(&json!({
			"type":"action",
			"id":"file-action",
			"sessionId":"session-1",
			"action":{"kind":"send","text":"Review","files":[{"transferId":"file-1","path":"/tmp/file"}]}
		})));
	}

	#[test]
	fn instance_status_accepts_boolean_capability_state() {
		let mut status = json!({
			"sessionId":"session",
			"project":"/project",
			"title":"Live session",
			"state":"idle"
		});
		assert!(validate_status(&status).is_ok());
		status["imagineModeEnabled"] = json!(true);
		assert!(validate_status(&status).is_ok());
		status["canCloseInstance"] = json!(true);
		assert!(validate_status(&status).is_ok());
		status["canCloseInstance"] = json!(false);
		assert!(validate_status(&status).is_ok());

		for (field, value) in
			[("imagineModeEnabled", json!("true")), ("canCloseInstance", json!("true"))]
		{
			let mut invalid = json!({
				"sessionId":"session",
				"project":"/project",
				"title":"Live session",
				"state":"idle"
			});
			invalid[field] = value;
			assert!(validate_status(&invalid).is_err(), "invalid status accepted: {invalid}");
		}
	}

	#[test]
	fn report_payloads_are_sessionless_and_use_the_exact_report_ranges() {
		let id = Uuid::new_v4().to_string();
		let request = |report: &str, range: Option<&str>| {
			let mut payload = json!({
				"type":"report",
				"id":id,
				"computerId":"computer-1",
				"instanceId":"instance-1",
				"report":report
			});
			if let Some(range) = range {
				payload["range"] = Value::String(range.to_owned());
			}
			payload
		};
		assert!(validate_routed_request(&request("usage", None)));
		let mut force_usage_refresh = request("usage", None);
		force_usage_refresh["refresh"] = Value::Bool(true);
		assert!(validate_routed_request(&force_usage_refresh));
		let mut cached_usage_refresh = request("usage", None);
		cached_usage_refresh["refresh"] = Value::Bool(false);
		assert!(validate_routed_request(&cached_usage_refresh));
		let mut invalid_usage_refresh = request("usage", None);
		invalid_usage_refresh["refresh"] = Value::String("yes".to_owned());
		assert!(!validate_routed_request(&invalid_usage_refresh));
		let mut invalid_dashboard_refresh = request("dashboard", None);
		invalid_dashboard_refresh["refresh"] = Value::Bool(true);
		assert!(!validate_routed_request(&invalid_dashboard_refresh));
		for range in ["1h", "24h", "2d", "3d", "7d", "30d", "90d", "all"] {
			assert!(validate_routed_request(&request("dashboard", Some(range))));
		}
		assert!(validate_routed_request(&request("dashboard", None)));
		assert!(!validate_routed_request(&request("usage", Some("24h"))));
		assert!(!validate_routed_request(&request("dashboard", Some("10m"))));
		assert!(validate_routed_request(&request("throughput", None)));
		assert!(!validate_routed_request(&request("throughput", Some("10s"))));
		let mut invalid_throughput_refresh = request("throughput", None);
		invalid_throughput_refresh["refresh"] = Value::Bool(true);
		assert!(!validate_routed_request(&invalid_throughput_refresh));
		assert!(!validate_routed_request(&json!({
			"type":"report",
			"id":"not-a-uuid",
			"computerId":"computer-1",
			"instanceId":"instance-1",
			"report":"usage"
		})));
		assert!(!validate_routed_request(&json!({
			"type":"report",
			"id":id,
			"computerId":"computer-1",
			"instanceId":"instance-1",
			"report":"usage",
			"sessionId":"session-1"
		})));
		assert!(!validate_routed_request(&json!({
			"type":"report",
			"id":id,
			"computerId":"computer-1",
			"instanceId":"instance-1",
			"identityId":"caller-controlled",
			"report":"usage"
		})));
		assert!(validate_response_payload(&json!({
			"type":"report",
			"id":id,
			"instanceId":"instance-1",
			"report":"usage",
			"data":{"providers":[]}
		})));
		assert!(!validate_response_payload(&json!({
			"type":"report",
			"id":id,
			"instanceId":"instance-1",
			"report":"usage",
			"data":[]
		})));
	}

	#[test]
	fn open_control_requests_require_a_boolean_and_the_exact_wire_shape() {
		let base = json!({
			"type":"control_open",
			"id":"request-1",
			"sessionId":"session-1",
			"open":true
		});
		assert!(is_request_type("control_open"));
		assert!(validate_routed_request(&base));
		let mut closed = base.clone();
		closed["open"] = Value::Bool(false);
		assert!(validate_routed_request(&closed));
		for invalid in [
			json!({
				"type":"control_open",
				"id":"request-1",
				"sessionId":"session-1",
				"open":"true"
			}),
			json!({
				"type":"control_open",
				"id":"request-1",
				"sessionId":"session-1",
				"open":true,
				"identityId":"caller-controlled"
			}),
			json!({
				"type":"control_open",
				"id":"request-1",
				"open":true
			}),
		] {
			assert!(
				!validate_routed_request(&invalid),
				"invalid control payload should fail: {invalid}"
			);
		}
	}

	#[test]
	fn image_chunks_are_limited_to_128_kibibytes_decoded() {
		use base64::Engine;

		let full_chunk =
			base64::engine::general_purpose::STANDARD.encode(vec![0; MAX_IMAGE_CHUNK_BYTES]);
		let too_large =
			base64::engine::general_purpose::STANDARD.encode(vec![0; MAX_IMAGE_CHUNK_BYTES + 1]);
		let payload = json!({
			"type":"image_chunk",
			"id":"chunk-1",
			"sessionId":"session",
			"transferId":"transfer-1",
			"offset":0,
			"data":full_chunk
		});
		assert!(validate_routed_request(&payload));
		assert!(!valid_image_chunk(&too_large));
	}

	#[test]
	fn attachment_chunks_must_match_the_declared_final_range() {
		use base64::Engine;

		let last_byte = base64::engine::general_purpose::STANDARD.encode([42]);
		let mut response = json!({
			"type":"attachment_chunk",
			"id":"pull-1",
			"sessionId":"session",
			"attachmentId":"attachment-1",
			"mime":"image/png",
			"size":MAX_IMAGE_CHUNK_BYTES + 1,
			"offset":MAX_IMAGE_CHUNK_BYTES,
			"data":last_byte
		});
		assert!(validate_response_payload(&response));
		response["offset"] = Value::from(0);
		assert!(!validate_response_payload(&response));
	}

	#[test]
	fn local_file_download_frames_are_bounded_and_match_the_requested_range() {
		use base64::Engine;

		let request = json!({
			"type":"file_download",
			"id":"download-1",
			"sessionId":"session",
			"path":"../outside/arbitrary.bin",
			"offset":0
		});
		assert!(validate_routed_request(&request));
		let mut invalid_request = request.clone();
		invalid_request["offset"] = Value::from(1);
		assert!(!validate_routed_request(&invalid_request));
		invalid_request = request.clone();
		invalid_request["path"] = Value::String("x".repeat(MAX_PROJECT_FILE_PATH_BYTES + 1));
		assert!(!validate_routed_request(&invalid_request));

		let final_byte = base64::engine::general_purpose::STANDARD.encode([42]);
		let mut response = json!({
			"type":"file_download_chunk",
			"id":"download-1",
			"sessionId":"session",
			"path":"../outside/arbitrary.bin",
			"name":"arbitrary.bin",
			"mime":"application/octet-stream",
			"size":MAX_IMAGE_CHUNK_BYTES + 1,
			"version":"1:2:3",
			"offset":MAX_IMAGE_CHUNK_BYTES,
			"data":final_byte
		});
		assert!(validate_response_payload(&response));
		response["offset"] = Value::from(0);
		assert!(!validate_response_payload(&response));
		response["size"] = Value::from(0);
		response["offset"] = Value::from(0);
		response["data"] = Value::String(String::new());
		assert!(validate_response_payload(&response));
		response["data"] = Value::String(final_byte);
		assert!(!validate_response_payload(&response));
	}

	#[test]
	fn history_limit_is_capped_before_forwarding() {
		let mut payload = json!({"type":"history","id":"request","sessionId":"session","limit":500});
		cap_history_limit(&mut payload);
		assert_eq!(payload["limit"], 50);
	}

	#[test]
	fn acme_challenges_use_certbot_webroot_layout() {
		let path = acme_challenge_path(Path::new("/tmp/acme"), "test-token");
		assert_eq!(path, Path::new("/tmp/acme/.well-known/acme-challenge/test-token"));
	}

	#[test]
	fn desktop_notification_event_does_not_require_a_top_level_request_id() {
		assert!(!requires_message_id("notify"));
		assert!(requires_message_id("pair_begin"));
	}

	#[test]
	fn activation_rate_limit_counts_every_code_attempt() {
		let limiter = RateLimiter::default();
		let ip = IpAddr::from([192, 0, 2, 1]);
		for _ in 0..MAX_ACTIVATION_ATTEMPTS {
			assert!(limiter.allow(ip));
		}
		assert!(!limiter.allow(ip));
	}

	#[test]
	fn pairing_failure_budget_is_stricter_and_successes_release_reservations() {
		let limiter = RateLimiter::default();
		let ip = IpAddr::from([192, 0, 2, 4]);
		for _ in 0..16 {
			assert!(limiter.reserve_pairing(ip));
			limiter.finish_pairing(ip, false);
		}
		for _ in 0..MAX_FAILED_PAIRING {
			assert!(limiter.reserve_pairing(ip));
			limiter.finish_pairing(ip, true);
		}
		assert!(!limiter.reserve_pairing(ip));
	}

	#[test]
	fn successful_auth_reconnects_release_reservations_without_spending_failure_budget() {
		let limiter = RateLimiter::default();
		let ip = IpAddr::from([192, 0, 2, 2]);
		for _ in 0..64 {
			assert!(limiter.reserve_auth(ip));
			limiter.finish_auth(ip, false);
		}
		for _ in 0..MAX_FAILED_AUTH {
			assert!(limiter.reserve_auth(ip));
			limiter.finish_auth(ip, true);
		}
		assert!(!limiter.reserve_auth(ip));
	}

	#[test]
	fn authentication_rate_limit_reserves_concurrent_attempts() {
		let limiter = RateLimiter::default();
		let ip = IpAddr::from([192, 0, 2, 3]);
		for _ in 0..MAX_FAILED_AUTH {
			assert!(limiter.reserve_auth(ip));
		}
		assert!(!limiter.reserve_auth(ip));
		for _ in 0..MAX_FAILED_AUTH {
			limiter.finish_auth(ip, false);
		}
		assert!(limiter.reserve_auth(ip));
		limiter.finish_auth(ip, false);
	}

	#[tokio::test]
	async fn sessionless_launchers_route_private_one_shot_decisions_without_fake_instances() {
		let root = tempfile::tempdir().expect("temporary store");
		let store = Arc::new(Store::open(&root.path().join("remote.sqlite3")).expect("open store"));
		let (owner_code, _) = store
			.issue_activation_code(1, 60_000)
			.expect("issue owner activation");
		let (desktop_credential, desktop) = store
			.activate(&owner_code, "Owner", DeviceKind::Desktop, "Workstation")
			.expect("activate desktop");
		let (owner_phone_credential, owner_phone) = store
			.activate(&owner_code, "Owner", DeviceKind::Phone, "Owner phone")
			.expect("activate owner phone");
		let (pairing_code, ..) = store
			.begin_pairing(&desktop, "Workstation")
			.expect("begin pairing");
		store
			.confirm_pairing(&owner_phone, &pairing_code)
			.expect("pair desktop");
		let (requester_code, _) = store
			.issue_activation_code(2, 60_000)
			.expect("issue requester activation");
		let (requester_credential, _requester) = store
			.activate(&requester_code, "Requester", DeviceKind::Phone, "Requester phone")
			.expect("activate requester");
		let desktop = store
			.authenticate(&desktop_credential)
			.expect("authenticate desktop");
		let owner_phone = store
			.authenticate(&owner_phone_credential)
			.expect("authenticate owner phone");
		let requester = store
			.authenticate(&requester_credential)
			.expect("authenticate requester");
		let computer_id = desktop
			.computer
			.as_ref()
			.expect("paired computer")
			.computer_id
			.clone();
		let owner_id = desktop.identity_id.clone();
		let session_desktop = desktop.clone();
		let requester_identity = requester.identity_id.clone();
		let requester_device = requester.device_id.clone();
		let relay = Relay::new(store, None).expect("create relay");
		let mut desktop_receiver = register_test_connection(&relay, "launcher", desktop);
		let mut session_receiver =
			register_test_connection(&relay, "session-instance", session_desktop);
		let mut owner_receiver = register_test_connection(&relay, "owner-phone", owner_phone);
		let mut requester_receiver = register_test_connection(&relay, "requester-phone", requester);

		assert!(
			relay
				.launcher_snapshot("owner-phone")
				.expect("subscribe owner phone")
				.is_empty()
		);
		assert!(
			relay
				.launcher_snapshot("requester-phone")
				.expect("subscribe requester phone")
				.is_empty()
		);
		assert_eq!(
			relay
				.route_launch_request(
					"requester-phone",
					&json!({
						"v":1,
						"type":"launch_request",
						"id":"offline-launch",
						"computerId":computer_id,
						"projectId":"project-opaque"
					})
				)
				.expect_err("offline launcher cannot accept a request"),
			"launcher_offline"
		);
		let registration = json!({
			"v":1,
			"type":"launch_register",
			"id":"register-1",
			"projects":[
				{
					"projectId":"project-opaque",
					"label":"Work",
					"models":["provider/model"],
					"effortsByModel":{"provider/model":["low"]}
				},
				{
					"projectId":"other-project",
					"label":"Other",
					"models":["provider/other"],
					"effortsByModel":{"provider/other":["high"]}
				}
			]
		});
		handle_launch_register(&relay, "launcher", &registration, Some(&json!("register-1")))
			.expect("register sessionless launcher");
		assert_eq!(queued_json(&mut desktop_receiver), json!({"v":1,"type":"ok","id":"register-1"}));
		let owner_presence = queued_json(&mut owner_receiver);
		assert_eq!(owner_presence["type"], "launcher_presence");
		assert_eq!(owner_presence["v"], 1);
		assert_eq!(owner_presence["state"], "online");
		assert_eq!(owner_presence["launcher"]["computerId"], computer_id);
		assert_eq!(owner_presence["launcher"]["ownerId"], owner_id);
		assert_eq!(
			owner_presence["launcher"]["projects"][0]["effortsByModel"]["provider/model"],
			json!(["low"])
		);
		let requester_presence = queued_json(&mut requester_receiver);
		assert_eq!(requester_presence["launcher"], owner_presence["launcher"]);
		assert_eq!(
			relay
				.launcher_snapshot("requester-phone")
				.expect("discover launcher")
				.len(),
			1
		);
		assert!(
			relay
				.instance_snapshot("requester-phone")
				.expect("session instances")
				.is_empty()
		);

		let invalid_effort = json!({
			"v":1,
			"type":"launch_request",
			"id":"bad-effort",
			"computerId":computer_id,
			"projectId":"project-opaque",
			"model":"provider/model",
			"effort":"high"
		});
		assert_eq!(
			relay
				.route_launch_request("requester-phone", &invalid_effort)
				.expect_err("effort must match selected model"),
			"stale_options"
		);
		let invalid_project_model = json!({
			"v":1,
			"type":"launch_request",
			"id":"bad-project-model",
			"computerId":computer_id,
			"projectId":"project-opaque",
			"model":"provider/other",
			"effort":"high"
		});
		assert_eq!(
			relay
				.route_launch_request("requester-phone", &invalid_project_model)
				.expect_err("model options belong to their project"),
			"stale_options"
		);
		assert_eq!(
			relay
				.route_request(
					"requester-phone",
					&computer_id,
					json!({"type":"subscribe","id":"fake-session","sessionId":"fake"})
				)
				.expect_err("launcher must not appear as a session"),
			"instance_offline"
		);

		let request = json!({
			"v":1,
			"type":"launch_request",
			"id":"launch-1",
			"computerId":computer_id,
			"projectId":"project-opaque",
			"model":"provider/model",
			"effort":"low"
		});
		relay
			.route_launch_request("requester-phone", &request)
			.expect("route non-owner launch request");
		let forwarded = queued_json(&mut desktop_receiver);
		assert_eq!(forwarded["type"], "launch_request");
		assert_eq!(forwarded["from"]["identityId"], requester_identity);
		assert_eq!(forwarded["from"]["deviceId"], requester_device);
		let pending = queued_json(&mut requester_receiver);
		assert_eq!(pending["v"], 1);
		assert_eq!(forwarded["payload"]["expiresAt"], pending["expiresAt"]);
		let mut expected_request = request.clone();
		expected_request["expiresAt"] = pending["expiresAt"].clone();
		assert_eq!(forwarded["payload"], expected_request);
		assert_eq!(pending["type"], "launch_pending");
		assert_eq!(pending["requestId"], "launch-1");

		let notify = json!({
			"v":1,
			"type":"launch_notify",
			"recipient":"owner",
			"requestId":"launch-1",
			"projectId":"project-opaque",
			"model":"provider/model",
			"effort":"low",
			"expiresAt":pending["expiresAt"]
		});
		let mut mismatched_expiry = notify.clone();
		mismatched_expiry["expiresAt"] =
			Value::from(pending["expiresAt"].as_i64().expect("authoritative expiry") + 1);
		assert_eq!(
			relay
				.notify_launch_owner("launcher", &mismatched_expiry)
				.expect_err("desktop must echo the relay deadline exactly"),
			"request_not_pending"
		);
		relay
			.notify_launch_owner("launcher", &notify)
			.expect("notify owner privately");
		let owner_notification = queued_json(&mut owner_receiver);
		assert_eq!(owner_notification["type"], "launch_pending");
		assert_eq!(owner_notification["v"], 1);
		assert_eq!(owner_notification["requester"]["identityId"], requester_identity);
		assert_eq!(owner_notification["requester"]["deviceId"], requester_device);
		assert_eq!(owner_notification["expiresAt"], pending["expiresAt"]);
		assert!(requester_receiver.try_recv().is_err());
		handle_launch_check(
			&relay,
			"owner-phone",
			&json!({"v":1,"type":"launch_check","id":"check-live","requestId":"launch-1"}),
		)
		.expect("owner refreshes authoritative pending request");
		let fresh_pending = queued_json(&mut owner_receiver);
		assert_eq!(fresh_pending["type"], "launch_pending");
		assert_eq!(fresh_pending["id"], "check-live");
		assert_eq!(fresh_pending["requester"]["deviceId"], requester_device);
		assert_eq!(fresh_pending["expiresAt"], pending["expiresAt"]);

		let decision = json!({
			"v":1,
			"type":"launch_decide",
			"id":"launch-1",
			"requestId":"launch-1",
			"decision":"allow"
		});
		assert_eq!(
			relay
				.route_launch_decision("requester-phone", &decision)
				.expect_err("only owner may decide"),
			"not_owner"
		);
		relay
			.route_launch_decision("owner-phone", &decision)
			.expect("owner approves one request");
		let forwarded_decision = queued_json(&mut desktop_receiver);
		assert_eq!(forwarded_decision["type"], "launch_decide");
		assert_eq!(forwarded_decision["from"]["identityId"], owner_id);
		assert_eq!(forwarded_decision["payload"]["decision"], "allow");
		assert_eq!(
			relay
				.route_launch_decision("owner-phone", &decision)
				.expect_err("owner approval is one-shot"),
			"decision_consumed"
		);

		let result = json!({
			"v":1,
			"type":"launch_result",
			"requestId":"launch-1",
			"state":"started",
			"instanceId":"managed-instance-1",
			"sessionId":"created-session",
			"projectId":"project-opaque",
			"model":"provider/model",
			"effort":"low"
		});
		relay
			.accept_launch_result("launcher", &result)
			.expect("hold success until actual instance registration");
		assert!(requester_receiver.try_recv().is_err());
		handle_register(
			&relay,
			"session-instance",
			&json!({
				"instanceId":"managed-instance-1",
				"status":{
					"sessionId":"created-session",
					"project":"Work",
					"title":"Created",
					"state":"idle"
				}
			}),
			Some(&json!("session-register-1")),
		)
		.expect("commit the managed session instance");
		assert_eq!(
			queued_json(&mut session_receiver),
			json!({"v":1,"type":"ok","id":"session-register-1"})
		);
		assert_eq!(queued_json(&mut requester_receiver)["type"], "instance");
		let requester_result = queued_json(&mut requester_receiver);
		assert_eq!(requester_result["v"], 1);
		assert_eq!(requester_result["state"], "started");
		assert_eq!(requester_result["instanceId"], "managed-instance-1");
		assert!(requester_result.get("requester").is_none());
		let owner_result = queued_json(&mut owner_receiver);
		assert_eq!(owner_result["state"], "started");
		assert_eq!(owner_result["instanceId"], "managed-instance-1");
		assert_eq!(owner_result["requester"]["identityId"], requester_identity);
		relay
			.route_launch_request("requester-phone", &request)
			.expect("replay cached terminal result");
		assert_eq!(queued_json(&mut requester_receiver), requester_result);
		assert!(desktop_receiver.try_recv().is_err(), "replay must never launch again");
		handle_launch_check(
			&relay,
			"owner-phone",
			&json!({"v":1,"type":"launch_check","id":"check-terminal","requestId":"launch-1"}),
		)
		.expect("owner rechecks a terminal request");
		let terminal_refresh = queued_json(&mut owner_receiver);
		assert_eq!(terminal_refresh["type"], "launch_result");
		assert_eq!(terminal_refresh["id"], "check-terminal");
		assert_eq!(terminal_refresh["instanceId"], "managed-instance-1");

		let owner_request = json!({
			"v":1,
			"type":"launch_request",
			"id":"owner-launch",
			"computerId":computer_id,
			"projectId":"project-opaque"
		});
		relay
			.route_launch_request("owner-phone", &owner_request)
			.expect("owner may request direct launch");
		let direct_request = queued_json(&mut desktop_receiver);
		assert_eq!(direct_request["from"]["identityId"], owner_id);
		let owner_pending = queued_json(&mut owner_receiver);
		assert_eq!(owner_pending["type"], "launch_pending");
		let mut expected_owner_request = owner_request.clone();
		expected_owner_request["expiresAt"] = owner_pending["expiresAt"].clone();
		assert_eq!(direct_request["payload"], expected_owner_request);
		handle_register(
			&relay,
			"session-instance",
			&json!({
				"instanceId":"managed-instance-2",
				"status":{
					"sessionId":"owner-session",
					"project":"Work",
					"title":"Owner session",
					"state":"idle"
				}
			}),
			Some(&json!("session-register-2")),
		)
		.expect("register the direct owner session");
		assert_eq!(queued_json(&mut session_receiver)["id"], "session-register-2");
		assert_eq!(queued_json(&mut requester_receiver)["type"], "instance");
		relay
			.accept_launch_result(
				"launcher",
				&json!({
					"v":1,
					"type":"launch_result",
					"requestId":"owner-launch",
					"state":"started",
					"instanceId":"managed-instance-2",
					"sessionId":"owner-session",
					"projectId":"project-opaque"
				}),
			)
			.expect("owner can start without a decision");
		assert_eq!(queued_json(&mut owner_receiver)["sessionId"], "owner-session");

		let pending_request = json!({
			"v":1,
			"type":"launch_request",
			"id":"launch-disable",
			"computerId":computer_id,
			"projectId":"project-opaque"
		});
		relay
			.route_launch_request("requester-phone", &pending_request)
			.expect("route request before disable");
		assert_eq!(queued_json(&mut desktop_receiver)["type"], "launch_request");
		assert_eq!(queued_json(&mut requester_receiver)["type"], "launch_pending");
		handle_set_enabled(&relay, "launcher", &json!({"enabled":false}), Some(&json!("disable")))
			.expect("disable paired computer");
		let offline = queued_json(&mut owner_receiver);
		assert_eq!(offline["type"], "launcher_presence");
		assert_eq!(offline["state"], "offline");
		assert_eq!(offline["computerId"], computer_id);
		assert_eq!(queued_json(&mut requester_receiver)["type"], "instance_remove");
		let requester_offline = queued_json(&mut requester_receiver);
		assert_eq!(requester_offline["type"], "launcher_presence");
		assert_eq!(requester_offline["state"], "offline");
		assert_eq!(queued_json(&mut requester_receiver)["state"], "rejected");
		let owner_rejected = queued_json(&mut owner_receiver);
		assert_eq!(owner_rejected["state"], "rejected");
		assert_eq!(owner_rejected["requester"]["deviceId"], requester_device);
		assert!(
			relay
				.launcher_snapshot("requester-phone")
				.expect("launcher list after disable")
				.is_empty()
		);
		assert_eq!(queued_json(&mut desktop_receiver)["type"], "computer");

		handle_set_enabled(&relay, "launcher", &json!({"enabled":true}), Some(&json!("enable")))
			.expect("re-enable paired computer");
		assert_eq!(queued_json(&mut desktop_receiver)["type"], "computer");
		handle_launch_register(
			&relay,
			"launcher",
			&json!({
				"v":1,
				"type":"launch_register",
				"id":"register-2",
				"projects":[
					{
						"projectId":"project-opaque",
						"label":"Work",
						"models":["provider/model"],
						"effortsByModel":{"provider/model":["low"]}
					},
					{
						"projectId":"other-project",
						"label":"Other",
						"models":["provider/other"],
						"effortsByModel":{"provider/other":["high"]}
					}
				]
			}),
			Some(&json!("register-2")),
		)
		.expect("register launcher after re-enable");
		assert_eq!(queued_json(&mut desktop_receiver)["id"], "register-2");
		assert_eq!(queued_json(&mut owner_receiver)["state"], "online");
		assert_eq!(queued_json(&mut requester_receiver)["state"], "online");
		let disconnect_request = json!({
			"v":1,
			"type":"launch_request",
			"id":"launch-disconnect",
			"computerId":computer_id,
			"projectId":"project-opaque"
		});
		relay
			.route_launch_request("requester-phone", &disconnect_request)
			.expect("route request before launcher disconnect");
		assert_eq!(queued_json(&mut desktop_receiver)["type"], "launch_request");
		assert_eq!(queued_json(&mut requester_receiver)["type"], "launch_pending");
		relay.remove_connection("launcher");
		assert_eq!(queued_json(&mut owner_receiver)["state"], "offline");
		assert_eq!(queued_json(&mut requester_receiver)["state"], "offline");
		assert_eq!(queued_json(&mut requester_receiver)["state"], "rejected");
		let owner_rejected = queued_json(&mut owner_receiver);
		assert_eq!(owner_rejected["state"], "rejected");
		assert_eq!(owner_rejected["requester"]["deviceId"], requester_device);
	}

	#[test]
	fn launcher_registration_rejects_paths_unknown_fields_and_invalid_effort_maps() {
		let valid = json!({
			"v":1,
			"type":"launch_register",
			"id":"register",
			"projects":[{
				"projectId":"opaque-id",
				"label":"Project",
				"models":["provider/model"],
				"effortsByModel":{"provider/model":["low"]}
			}]
		});
		assert!(parse_launch_registration(&valid).is_some());
		let mut default_only = valid.clone();
		default_only["projects"][0]["models"] = json!([]);
		default_only["projects"][0]["effortsByModel"] = json!({});
		assert!(parse_launch_registration(&default_only).is_some());
		let mut path = valid.clone();
		path["projects"][0]["projectId"] = Value::String("/home/user/project".to_owned());
		assert!(parse_launch_registration(&path).is_none());
		let mut unknown = valid.clone();
		unknown["projects"][0]["path"] = Value::String("/home/user/project".to_owned());
		assert!(parse_launch_registration(&unknown).is_none());
		let mut invalid_efforts = valid.clone();
		invalid_efforts["projects"][0]["effortsByModel"]["provider/model"] = json!(["low", "low"]);
		assert!(parse_launch_registration(&invalid_efforts).is_none());

		let mut too_many_models = valid.clone();
		too_many_models["projects"][0]["models"] = json!(
			(0..=MAX_LAUNCH_MODELS)
				.map(|index| format!("provider/model-{index}"))
				.collect::<Vec<_>>()
		);
		too_many_models["projects"][0]["effortsByModel"] = json!({});
		assert!(
			serde_json::to_vec(&too_many_models)
				.expect("serialize model-limit registration")
				.len()
				< MAX_LAUNCH_REGISTRATION_BYTES
		);
		assert!(parse_launch_registration(&too_many_models).is_none());

		let mut too_many_efforts = valid.clone();
		too_many_efforts["projects"][0]["effortsByModel"]["provider/model"] = json!(
			(0..=MAX_LAUNCH_EFFORTS)
				.map(|index| format!("effort-{index}"))
				.collect::<Vec<_>>()
		);
		assert!(
			serde_json::to_vec(&too_many_efforts)
				.expect("serialize effort-limit registration")
				.len()
				< MAX_LAUNCH_REGISTRATION_BYTES
		);
		assert!(parse_launch_registration(&too_many_efforts).is_none());

		let mut too_long_model = valid.clone();
		too_long_model["projects"][0]["models"] = json!(["x".repeat(513)]);
		too_long_model["projects"][0]["effortsByModel"] = json!({});
		assert!(parse_launch_registration(&too_long_model).is_none());

		let huge_efforts = (0..MAX_LAUNCH_EFFORTS)
			.map(|index| format!("{index:03}{}", "x".repeat(509)))
			.collect::<Vec<_>>();
		let oversized = json!({
			"v":1,
			"type":"launch_register",
			"id":"oversized",
			"projects":[{
				"projectId":"opaque-id",
				"label":"Project",
				"models":["provider/model"],
				"effortsByModel":{"provider/model":huge_efforts}
			}]
		});
		let oversized_bytes = serde_json::to_vec(&oversized)
			.expect("serialize aggregate-limit registration")
			.len();
		assert!(oversized_bytes > MAX_LAUNCH_REGISTRATION_BYTES);
		assert!(oversized_bytes < MAX_FRAME_BYTES);
		assert!(parse_launch_registration(&oversized).is_none());
	}

	fn register_test_connection(
		relay: &Relay,
		connection_id: &str,
		device: Device,
	) -> mpsc::Receiver<QueuedMessage> {
		let (sender, receiver) = mpsc::channel(8);
		let cancellation = CancellationToken::new();
		assert!(relay.register_connection(connection_id, Client {
			device,
			outbound: Outbound {
				sender,
				queued_bytes: Arc::new(AtomicUsize::new(0)),
				cancellation: cancellation.clone(),
				closing: Arc::new(AtomicBool::new(false)),
			},
			cancellation,
			registered_instance: None,
			registered_launcher: false,
			subscription: None,
			watching_instances: false,
			watching_launchers: false,
		}));
		receiver
	}

	#[tokio::test]
	async fn authenticated_registration_rejects_a_device_revoked_after_authentication() {
		let root = tempfile::tempdir().expect("temporary store");
		let store = Arc::new(Store::open(&root.path().join("remote.sqlite3")).expect("open store"));
		let (code, _) = store
			.issue_activation_code(1, 60_000)
			.expect("issue activation code");
		let (credential, _) = store
			.activate(&code, "Alice", DeviceKind::Phone, "Phone")
			.expect("activate phone");
		let authenticated = store.authenticate(&credential).expect("authenticate phone");
		store
			.revoke_device(&authenticated, &authenticated.device_id)
			.expect("revoke authenticated phone");
		let relay = Relay::new(store, None).expect("create relay");
		let (sender, _receiver) = mpsc::channel(1);
		let cancellation = CancellationToken::new();
		let client = Client {
			device: authenticated,
			outbound: Outbound {
				sender,
				queued_bytes: Arc::new(AtomicUsize::new(0)),
				cancellation: cancellation.clone(),
				closing: Arc::new(AtomicBool::new(false)),
			},
			cancellation,
			registered_instance: None,
			registered_launcher: false,
			subscription: None,
			watching_instances: false,
			watching_launchers: false,
		};

		assert!(matches!(
			relay.register_authenticated_connection("revoked-phone", client),
			Err(StoreError::Credential)
		));
		assert!(relay.get_client("revoked-phone").is_none());
	}

	#[tokio::test]
	async fn unsubscribe_and_expiry_release_pending_route_ids() {
		let root = tempfile::tempdir().expect("temporary store");
		let store = Arc::new(Store::open(&root.path().join("remote.sqlite3")).expect("open store"));
		let (code, _) = store
			.issue_activation_code(1, 60_000)
			.expect("issue activation code");
		let (desktop_credential, desktop) = store
			.activate(&code, "Alice", DeviceKind::Desktop, "Computer")
			.expect("activate computer");
		let (phone_credential, phone) = store
			.activate(&code, "Alice", DeviceKind::Phone, "Phone")
			.expect("activate phone");
		let (pairing_code, ..) = store
			.begin_pairing(&desktop, "Computer")
			.expect("begin pairing");
		store
			.confirm_pairing(&phone, &pairing_code)
			.expect("pair phone");
		let desktop = store
			.authenticate(&desktop_credential)
			.expect("authenticate computer");
		let phone = store
			.authenticate(&phone_credential)
			.expect("authenticate phone");
		let relay = Relay::new(store, None).expect("create relay");
		let _desktop_receiver = register_test_connection(&relay, "desktop", desktop);
		let _phone_receiver = register_test_connection(&relay, "phone", phone);
		relay
			.register_instance(
				"desktop",
				"instance",
				json!({"sessionId":"session","project":"project","title":"Title","state":"idle"}),
			)
			.expect("register instance");
		relay
			.state
			.lock()
			.expect("lock relay state")
			.connections
			.get_mut("phone")
			.expect("phone connection")
			.subscription = Some(Subscription {
			instance_id: "instance".to_owned(),
			session_id:  "session".to_owned(),
		});

		let request = json!({
			"type":"action",
			"id":"reusable-request",
			"sessionId":"session",
			"action":{"kind":"send","text":"Hello"}
		});
		assert_eq!(
			relay
				.route_request("phone", "instance", request.clone())
				.expect("route request")
				.0,
			"desktop"
		);
		relay
			.route_request("phone", "instance", json!({"type":"unsubscribe"}))
			.expect("unsubscribe");
		assert!(
			!relay
				.state
				.lock()
				.expect("lock relay state")
				.pending_routes
				.contains_key(&("phone".to_owned(), "s:reusable-request".to_owned()))
		);

		relay
			.state
			.lock()
			.expect("lock relay state")
			.connections
			.get_mut("phone")
			.expect("phone connection")
			.subscription = Some(Subscription {
			instance_id: "instance".to_owned(),
			session_id:  "session".to_owned(),
		});
		assert_eq!(
			relay
				.route_request("phone", "instance", request.clone())
				.expect("cancelled request ID can be reused")
				.0,
			"desktop"
		);
		{
			let mut state = relay.state.lock().expect("lock relay state");
			state
				.pending_routes
				.get_mut(&("phone".to_owned(), "s:reusable-request".to_owned()))
				.expect("pending route")
				.started_at = Instant::now()
				.checked_sub(PENDING_ROUTE_TTL + Duration::from_secs(1))
				.expect("past instant");
		}
		relay.expire_pending_routes(Instant::now());
		assert!(
			!relay
				.state
				.lock()
				.expect("lock relay state")
				.pending_routes
				.contains_key(&("phone".to_owned(), "s:reusable-request".to_owned()))
		);
		assert_eq!(
			relay
				.route_request("phone", "instance", request)
				.expect("expired request ID can be reused")
				.0,
			"desktop"
		);
	}

	fn queued_json(receiver: &mut mpsc::Receiver<QueuedMessage>) -> Value {
		let queued = receiver.try_recv().expect("receive queued message");
		let Message::Text(text) = queued.message else {
			panic!("expected a JSON text message");
		};
		serde_json::from_str(&text.to_string()).expect("parse queued JSON")
	}
}

async fn run_push_worker(client: reqwest::Client, mut receiver: mpsc::Receiver<PushBatch>) {
	let concurrency = Arc::new(tokio::sync::Semaphore::new(8));
	while let Some(batch) = receiver.recv().await {
		for url in batch.urls {
			let Ok(permit) = concurrency.clone().acquire_owned().await else {
				return;
			};
			let client = client.clone();
			let body = batch.body.clone();
			tokio::spawn(async move {
				let _permit = permit;
				let _ = client
					.post(url)
					.header("X-UnifiedPush", "1")
					.header("Cache", "no")
					.header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
					.body(body)
					.send()
					.await;
			});
		}
	}
}

impl Outbound {
	fn send(&self, value: Value) -> bool {
		if self.closing.load(Ordering::Acquire) {
			return false;
		}
		self.send_with_close(value, false)
	}

	fn send_then_close(&self, value: Value) -> bool {
		self.closing.store(true, Ordering::Release);
		self.send_with_close(value, true)
	}

	fn send_with_close(&self, value: Value, close_after_send: bool) -> bool {
		let Ok(text) = serde_json::to_string(&value) else {
			return false;
		};
		let bytes = text.len();
		if bytes > MAX_FRAME_BYTES {
			self.cancellation.cancel();
			return false;
		}
		if self
			.queued_bytes
			.try_update(Ordering::AcqRel, Ordering::Acquire, |queued| {
				(queued.saturating_add(bytes) <= MAX_QUEUED_BYTES).then_some(queued + bytes)
			})
			.is_err()
		{
			self.cancellation.cancel();
			return false;
		}
		let queued = QueuedMessage {
			message: Message::Text(text.into()),
			bytes,
			queued_bytes: self.queued_bytes.clone(),
			close_after_send,
		};
		if self.sender.try_send(queued).is_err() {
			self.queued_bytes.fetch_sub(bytes, Ordering::AcqRel);
			self.cancellation.cancel();
			return false;
		}
		true
	}
}

impl RateLimiter {
	fn allow(&self, ip: IpAddr) -> bool {
		let now = now_ms();
		let Ok(mut entries) = self.entries.lock() else {
			return false;
		};
		entries.retain(|_, entry| now.saturating_sub(entry.window_start) < AUTH_WINDOW_MS);
		if entries.len() >= 4096 && !entries.contains_key(&ip) {
			return false;
		}
		let entry = entries.entry(ip).or_insert(RateEntry {
			window_start: now,
			counted:      0,
			reserved:     0,
		});
		reset_rate_window(entry, now);
		if entry.counted >= MAX_ACTIVATION_ATTEMPTS {
			return false;
		}
		entry.counted += 1;
		true
	}

	fn reserve_auth(&self, ip: IpAddr) -> bool {
		self.reserve(ip, MAX_FAILED_AUTH)
	}

	fn reserve_pairing(&self, ip: IpAddr) -> bool {
		self.reserve(ip, MAX_FAILED_PAIRING)
	}

	fn reserve(&self, ip: IpAddr, limit: u32) -> bool {
		let now = now_ms();
		let Ok(mut entries) = self.entries.lock() else {
			return false;
		};
		entries.retain(|_, entry| now.saturating_sub(entry.window_start) < AUTH_WINDOW_MS);
		if entries.len() >= 4096 && !entries.contains_key(&ip) {
			return false;
		}
		let entry = entries.entry(ip).or_insert(RateEntry {
			window_start: now,
			counted:      0,
			reserved:     0,
		});
		reset_rate_window(entry, now);
		if entry.counted.saturating_add(entry.reserved) >= limit {
			return false;
		}
		entry.reserved += 1;
		true
	}

	fn finish_auth(&self, ip: IpAddr, failed: bool) {
		self.finish(ip, failed, MAX_FAILED_AUTH);
	}

	fn finish_pairing(&self, ip: IpAddr, failed: bool) {
		self.finish(ip, failed, MAX_FAILED_PAIRING);
	}

	fn finish(&self, ip: IpAddr, failed: bool, limit: u32) {
		let now = now_ms();
		let Ok(mut entries) = self.entries.lock() else {
			return;
		};
		entries.retain(|_, entry| now.saturating_sub(entry.window_start) < AUTH_WINDOW_MS);
		let Some(entry) = entries.get_mut(&ip) else {
			return;
		};
		reset_rate_window(entry, now);
		entry.reserved = entry.reserved.saturating_sub(1);
		if failed {
			entry.counted = entry.counted.saturating_add(1).min(limit);
		}
	}
}

const fn reset_rate_window(entry: &mut RateEntry, now: i64) {
	if now.saturating_sub(entry.window_start) >= AUTH_WINDOW_MS {
		*entry = RateEntry { window_start: now, counted: 0, reserved: 0 };
	}
}

#[cfg(unix)]
async fn run_admin_socket(
	path: &Path,
	relay: Arc<Relay>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
	use std::os::unix::fs::PermissionsExt;

	use tokio::net::UnixListener;
	if let Some(parent) = path
		.parent()
		.filter(|parent| !parent.as_os_str().is_empty())
	{
		tokio::fs::create_dir_all(parent).await?;
	}
	if path.exists() {
		if tokio::net::UnixStream::connect(path).await.is_ok() {
			return Err("admin socket is already in use".into());
		}
		tokio::fs::remove_file(path).await?;
	}
	let listener = UnixListener::bind(path)?;
	tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).await?;
	loop {
		let (stream, _) = listener.accept().await?;
		let relay = relay.clone();
		tokio::spawn(async move {
			let _ = handle_admin(stream, relay).await;
		});
	}
}

#[cfg(unix)]
async fn handle_admin(
	mut stream: tokio::net::UnixStream,
	relay: Arc<Relay>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
	use tokio::io::{AsyncReadExt, AsyncWriteExt};
	let mut bytes = Vec::new();
	let read = tokio::time::timeout(
		Duration::from_secs(2),
		(&mut stream).take(4097).read_to_end(&mut bytes),
	)
	.await;
	let response = if bytes.len() > 4096 {
		json!({"ok":false,"error":"request_too_large"})
	} else if read.is_err() || read.is_ok_and(|result| result.is_err()) {
		json!({"ok":false,"error":"invalid_request"})
	} else {
		let request = serde_json::from_slice::<Value>(&bytes).ok();
		match request {
			Some(request)
				if request.get("command").and_then(Value::as_str) == Some("revoke_device")
					&& request.get("deviceId").and_then(Value::as_str).is_some() =>
			{
				let device_id = request
					.get("deviceId")
					.and_then(Value::as_str)
					.unwrap_or_default();
				match relay.store.revoke_device_admin(device_id) {
					Ok(identity_id) => {
						relay.revoke_device(device_id, &identity_id, None);
						json!({"ok":true})
					},
					Err(error) => json!({"ok":false,"error":store_error_code(&error)}),
				}
			},
			_ => json!({"ok":false,"error":"invalid_request"}),
		}
	};
	stream
		.write_all(serde_json::to_string(&response)?.as_bytes())
		.await?;
	stream.shutdown().await?;
	Ok(())
}

#[cfg(unix)]
pub async fn revoke_via_admin_socket(path: &Path, device_id: &str) -> Result<bool, std::io::Error> {
	use tokio::io::{AsyncReadExt, AsyncWriteExt};
	let mut stream = tokio::net::UnixStream::connect(path).await?;
	let request = json!({"command":"revoke_device","deviceId":device_id});
	stream.write_all(format!("{request}\n").as_bytes()).await?;
	stream.shutdown().await?;
	let mut response = String::new();
	stream.read_to_string(&mut response).await?;
	Ok(serde_json::from_str::<Value>(&response)
		.ok()
		.and_then(|value| value.get("ok").and_then(Value::as_bool))
		.unwrap_or(false))
}

#[cfg(not(unix))]
pub async fn revoke_via_admin_socket(
	_path: &Path,
	_device_id: &str,
) -> Result<bool, std::io::Error> {
	Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "admin socket requires Unix"))
}

#[cfg(unix)]
async fn wait_for_shutdown() {
	use tokio::signal::unix::{SignalKind, signal};
	let Ok(mut terminate) = signal(SignalKind::terminate()) else {
		let _ = tokio::signal::ctrl_c().await;
		return;
	};
	let Ok(mut interrupt) = signal(SignalKind::interrupt()) else {
		let _ = terminate.recv().await;
		return;
	};
	tokio::select! {
		_ = terminate.recv() => {},
		_ = interrupt.recv() => {},
	}
}

#[cfg(not(unix))]
async fn wait_for_shutdown() {
	let _ = tokio::signal::ctrl_c().await;
}

#[cfg(unix)]
fn termination_signal() -> Result<tokio::signal::unix::Signal, std::io::Error> {
	tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
}

#[cfg(not(unix))]
fn termination_signal() -> Result<tokio::signal::ctrl_c::CtrlC, std::io::Error> {
	tokio::signal::ctrl_c()
}

#[cfg(unix)]
fn reload_signal() -> Result<tokio::signal::unix::Signal, std::io::Error> {
	tokio::signal::unix::signal(tokio::signal::unix::SignalKind::hangup())
}

#[cfg(not(unix))]
fn reload_signal() -> Result<tokio::signal::ctrl_c::CtrlC, std::io::Error> {
	tokio::signal::ctrl_c()
}
