use std::{path::PathBuf, process::ExitCode, time::Duration};

use clap::{Parser, Subcommand};
use omp_remote_server::{
	config::Config,
	server::{check_certificate, revoke_via_admin_socket, serve, serve_acme},
	store::Store,
};

#[derive(Parser)]
#[command(name = "omp-remote-server", version, about = "OMP Remote relay and operator commands")]
struct Cli {
	#[command(subcommand)]
	command: Command,
}

#[derive(Subcommand)]
enum Command {
	Serve {
		#[arg(long, default_value = "/etc/omp-remote/server.toml")]
		config: PathBuf,
	},
	ServeAcme {
		#[arg(long, default_value = "/etc/omp-remote/server.toml")]
		config: PathBuf,
	},
	IssueCode {
		#[arg(long)]
		db:   PathBuf,
		#[arg(long, value_parser = clap::value_parser!(u8).range(1..=2))]
		slot: u8,
		#[arg(long, default_value = "24h", value_parser = parse_duration)]
		ttl:  Duration,
	},
	ListDevices {
		#[arg(long)]
		db: PathBuf,
	},
	RevokeDevice {
		#[arg(long, default_value = "/etc/omp-remote/server.toml")]
		config: PathBuf,
		#[arg(long)]
		device: String,
	},
	CheckCertificate {
		#[arg(long, default_value = "/etc/omp-remote/server.toml")]
		config:    PathBuf,
		#[arg(long, default_value_t = 2)]
		warn_days: u64,
	},
}

#[tokio::main]
async fn main() -> ExitCode {
	initialize_logging();
	match run(Cli::parse()).await {
		Ok(()) => ExitCode::SUCCESS,
		Err(error) => {
			eprintln!("{error}");
			ExitCode::FAILURE
		},
	}
}

async fn run(cli: Cli) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
	match cli.command {
		Command::Serve { config } => {
			let config = Config::load(&config)?;
			serve(&config).await?;
		},
		Command::ServeAcme { config } => {
			let config = Config::load(&config)?;
			serve_acme(&config).await?;
		},
		Command::IssueCode { db, slot, ttl } => {
			let store = Store::open(&db)?;
			let ttl_ms = ttl.as_millis().min(i64::MAX as u128) as i64;
			let (code, expires_at) = store.issue_activation_code(i64::from(slot), ttl_ms)?;
			println!("{code}\nexpires_at_ms={expires_at}");
		},
		Command::ListDevices { db } => {
			let store = Store::open(&db)?;
			println!("{}", serde_json::to_string_pretty(&store.operator_devices()?)?);
		},
		Command::RevokeDevice { config, device } => {
			let config = Config::load(&config)?;
			let revoked = match revoke_via_admin_socket(&config.admin_socket, &device).await {
				Ok(revoked) => revoked,
				Err(error) if !config.admin_socket.exists() => {
					let store = Store::open(&config.database)?;
					store.revoke_device_admin(&device)?;
					let _ = error;
					true
				},
				Err(error) => return Err(error.into()),
			};
			if !revoked {
				return Err("device was not found or was not revoked".into());
			}
			println!("Device revoked");
		},
		Command::CheckCertificate { config, warn_days } => {
			let config = Config::load(&config)?;
			check_certificate(&config, warn_days)?;
			println!("Certificate is valid and not near expiry");
		},
	}
	Ok(())
}

fn parse_duration(value: &str) -> Result<Duration, String> {
	let (number, multiplier) = if let Some(number) = value.strip_suffix("s") {
		(number, 1)
	} else if let Some(number) = value.strip_suffix("m") {
		(number, 60)
	} else if let Some(number) = value.strip_suffix("h") {
		(number, 60 * 60)
	} else if let Some(number) = value.strip_suffix("d") {
		(number, 24 * 60 * 60)
	} else {
		(value, 1)
	};
	let number = number
		.parse::<u64>()
		.map_err(|_| "duration must be an integer followed by s, m, h, or d".to_owned())?;
	let seconds = number
		.checked_mul(multiplier)
		.ok_or_else(|| "duration is too large".to_owned())?;
	Ok(Duration::from_secs(seconds))
}

fn initialize_logging() {
	let filter = tracing_subscriber::EnvFilter::try_from_default_env()
		.unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
	tracing_subscriber::fmt()
		.with_env_filter(filter)
		.with_target(false)
		.init();
}
