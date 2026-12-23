use std::{
	net::SocketAddr,
	path::{Path, PathBuf},
};

use thiserror::Error;
use url::Url;
use x509_parser::{certificate::X509Certificate, extensions::GeneralName};

#[derive(Clone, Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
	pub listen:       String,
	pub http_listen:  String,
	pub public_ip:    String,
	pub database:     PathBuf,
	pub certificate:  PathBuf,
	pub private_key:  PathBuf,
	pub acme_webroot: PathBuf,
	pub admin_socket: PathBuf,
	#[serde(default)]
	pub push_origin:  Option<String>,
}

#[derive(Debug, Error)]
pub enum ConfigError {
	#[error("configuration file could not be read or parsed")]
	ReadOrParse,
	#[error("listen address is invalid")]
	Address,
	#[error("public_ip must be a literal IP address")]
	PublicIp,
	#[error("push_origin must be an HTTPS origin without credentials, path, query, or fragment")]
	PushOrigin,
	#[error("certificate file could not be parsed")]
	Certificate,
	#[error("certificate has no IP subject alternative name matching public_ip")]
	CertificateIp,
	#[error("certificate has expired")]
	Expired,
	#[error("certificate is not yet valid")]
	NotYetValid,
	#[error("certificate expires within the warning period")]
	ExpiringSoon,
}

impl Config {
	pub fn load(path: &Path) -> Result<Self, ConfigError> {
		let source = std::fs::read_to_string(path).map_err(|_| ConfigError::ReadOrParse)?;
		let config: Self = toml::from_str(&source).map_err(|_| ConfigError::ReadOrParse)?;
		config.validate()?;
		Ok(config)
	}

	pub fn validate(&self) -> Result<(), ConfigError> {
		self
			.listen
			.parse::<SocketAddr>()
			.map_err(|_| ConfigError::Address)?;
		self
			.http_listen
			.parse::<SocketAddr>()
			.map_err(|_| ConfigError::Address)?;
		self
			.public_ip
			.parse::<std::net::IpAddr>()
			.map_err(|_| ConfigError::PublicIp)?;
		if let Some(origin) = self.push_origin.as_deref() {
			parse_push_origin(origin)?;
		}
		Ok(())
	}

	pub fn push_origin_url(&self) -> Result<Option<Url>, ConfigError> {
		self
			.push_origin
			.as_deref()
			.map(parse_push_origin)
			.transpose()
	}

	pub fn verify_certificate(&self, cert_path: &Path) -> Result<i64, ConfigError> {
		let expected_ip = self
			.public_ip
			.parse::<std::net::IpAddr>()
			.map_err(|_| ConfigError::PublicIp)?;
		let mut reader = std::io::BufReader::new(
			std::fs::File::open(cert_path).map_err(|_| ConfigError::Certificate)?,
		);
		let der = rustls_pemfile::certs(&mut reader)
			.next()
			.ok_or(ConfigError::Certificate)?
			.map_err(|_| ConfigError::Certificate)?;
		let (_, certificate) =
			x509_parser::parse_x509_certificate(der.as_ref()).map_err(|_| ConfigError::Certificate)?;
		if !has_ip_san(&certificate, expected_ip) {
			return Err(ConfigError::CertificateIp);
		}
		let not_after = certificate.validity().not_after.timestamp();
		let not_before = certificate.validity().not_before.timestamp();
		let now = std::time::SystemTime::now()
			.duration_since(std::time::UNIX_EPOCH)
			.unwrap_or_default()
			.as_secs()
			.min(i64::MAX as u64) as i64;
		if not_before > now {
			return Err(ConfigError::NotYetValid);
		}
		if not_after <= now {
			return Err(ConfigError::Expired);
		}
		Ok(not_after)
	}
}

pub fn parse_push_origin(value: &str) -> Result<Url, ConfigError> {
	let url = Url::parse(value).map_err(|_| ConfigError::PushOrigin)?;
	if url.scheme() != "https"
		|| url.host_str().is_none()
		|| !url.username().is_empty()
		|| url.password().is_some()
		|| (url.path() != "" && url.path() != "/")
		|| url.query().is_some()
		|| url.fragment().is_some()
	{
		return Err(ConfigError::PushOrigin);
	}
	Ok(url)
}

fn has_ip_san(certificate: &X509Certificate<'_>, expected: std::net::IpAddr) -> bool {
	let Ok(Some(extension)) = certificate.subject_alternative_name() else {
		return false;
	};
	let sans = extension.value;
	sans.general_names.iter().any(|name| {
		let GeneralName::IPAddress(bytes) = name else {
			return false;
		};
		match expected {
			std::net::IpAddr::V4(ip) => *bytes == ip.octets(),
			std::net::IpAddr::V6(ip) => *bytes == ip.octets(),
		}
	})
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn relay_config_requires_explicit_listener_ip_and_private_paths() {
		let config = toml::from_str::<Config>(
			r#"
listen = "127.0.0.1:9443"
http_listen = "127.0.0.1:9080"
public_ip = "127.0.0.1"
database = "/tmp/remote.sqlite3"
certificate = "/tmp/fullchain.pem"
private_key = "/tmp/privkey.pem"
acme_webroot = "/tmp/acme"
admin_socket = "/tmp/admin.sock"
"#,
		)
		.expect("parse explicit service config");
		config.validate().expect("validate service config");
	}

	#[test]
	fn push_origin_rejects_non_origin_urls_and_credentials() {
		assert!(parse_push_origin("https://ntfy.example").is_ok());
		for invalid in [
			"http://ntfy.example",
			"https://user@ntfy.example",
			"https://ntfy.example/topic",
			"https://ntfy.example/?up=1",
			"https://ntfy.example/#fragment",
		] {
			assert!(parse_push_origin(invalid).is_err(), "{invalid}");
		}
	}
}
