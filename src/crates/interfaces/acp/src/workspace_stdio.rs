//! Private process mode for agents which launch MCP servers over stdio.
//! Only the running host can opt in. This helper starts no runtime, reads no
//! product configuration and forwards no traffic until its local handshake.
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, Shutdown, SocketAddr, TcpStream};
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::Duration;

pub const WORKSPACE_STDIO_COMMAND: &str = "__openbitfun-acp-workspace-mcp";
pub(crate) const PORT: &str = "OPENBITFUN_WORKSPACE_MCP_PORT";
pub(crate) const KEY: &str = "OPENBITFUN_WORKSPACE_MCP_KEY";
pub(crate) const TIMEOUT: Duration = Duration::from_secs(5);
pub(crate) const UNAVAILABLE: &str = "fleet_acp_workspace_stdio_unavailable: This device cannot start the workspace stdio bridge. Update OpenBitFun on the agent device.";

static EXECUTABLE: OnceLock<PathBuf> = OnceLock::new();

/// Called by the CLI or a desktop runner that implements the early entry
/// point. An older runner must never be relaunched as an MCP subprocess.
pub fn enable_workspace_stdio() {
    if let Ok(path) = std::env::current_exe() {
        if path.is_absolute() && path.to_str().is_some() {
            let _ = EXECUTABLE.set(path);
        }
    }
}

pub(crate) fn executable() -> Option<&'static PathBuf> {
    EXECUTABLE.get()
}

pub fn serve_workspace_stdio() -> Result<(), String> {
    let port = std::env::var(PORT)
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|&p| p != 0)
        .ok_or("Missing workspace MCP port")?;
    let key = std::env::var(KEY).map_err(|_| "Missing workspace MCP key")?;
    if !valid_key(&key) {
        return Err("Invalid workspace MCP key".into());
    }
    // Keep stdout exclusively for newline-delimited MCP messages.
    forward(port, &key, io::stdin(), io::stdout().lock())
        .map_err(|e| format!("Workspace MCP connection failed: {e}"))
}

fn valid_key(key: &str) -> bool {
    uuid::Uuid::parse_str(key).is_ok_and(|id| id.get_version_num() == 4 && id.to_string() == key)
}

fn forward(
    port: u16,
    key: &str,
    input: impl Read + Send + 'static,
    output: impl Write,
) -> io::Result<()> {
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut incoming = TcpStream::connect_timeout(&address, TIMEOUT)?;
    incoming.set_nodelay(true)?;
    incoming.set_read_timeout(Some(TIMEOUT))?;
    incoming.write_all(key.as_bytes())?;
    let mut ready = [0u8; 1];
    incoming.read_exact(&mut ready)?;
    if ready != [1] {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Workspace MCP rejected",
        ));
    }
    incoming.set_read_timeout(None)?;
    let mut outgoing = incoming.try_clone()?;
    // A process blocked on its stdin must still exit when the session owner
    // closes the socket. The dedicated process exits with the reader here.
    std::thread::Builder::new()
        .name("workspace-mcp-input".into())
        .spawn(move || {
            let _ = relay(input, &mut outgoing);
            let _ = outgoing.shutdown(Shutdown::Write);
        })?;
    let result = relay(&mut incoming, output);
    let _ = incoming.shutdown(Shutdown::Both);
    result
}

// Both sides are long-lived streams. Deliver partial chunks immediately,
// including to buffered destinations, before blocking on the next read.
fn relay(mut input: impl Read, mut output: impl Write) -> io::Result<()> {
    let mut buffer = [0; 8192];
    loop {
        match input.read(&mut buffer) {
            Ok(0) => return Ok(()),
            Ok(n) => {
                output.write_all(&buffer[..n])?;
                output.flush()?;
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forwards_each_partial_chunk_before_reading_more() {
        let mut bytes = Vec::new();
        let mut writer = io::BufWriter::new(&mut bytes);
        // Read::chain supplies two chunks split inside a UTF-8 character.
        relay(
            b"abc\xe7".as_slice().chain(b"\x8c\xab\n".as_slice()),
            &mut writer,
        )
        .unwrap();
        assert!(writer.buffer().is_empty());
        assert_eq!(writer.get_ref().as_slice(), "abc猫\n".as_bytes());
    }

    #[test]
    fn credentials_are_exact_and_never_read_from_arguments() {
        let key = uuid::Uuid::new_v4().to_string();
        assert!(valid_key(&key));
        assert!(!valid_key(&key.replace('-', "")));
        assert!(!valid_key(&format!("{key}\n")));
        assert!(!valid_key(&uuid::Uuid::nil().to_string()));
    }
}
