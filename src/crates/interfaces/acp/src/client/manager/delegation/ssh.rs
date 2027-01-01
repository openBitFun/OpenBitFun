//! An ACP process on an SSH target cannot reach the session host's loopback.
//! Pass a stdio MCP server on the target and relay JSON lines on a separate
//! workspace channel. Neither an inbound port nor another credential is needed.
use super::*;
use agent_client_protocol::schema::McpServerStdio;
use tokio::io::{
    AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader,
};

// mkfifo is confined to an exclusively created private directory. Keep both
// ends open so a client can restart its MCP process during the session. EOF
// from the workspace channel tears down both FIFOs and the background reader.
const HOST: &str = r#"set -eu
umask 077
mkdir "$1"
trap 'rm -f "$1/requests" "$1/replies"; rmdir "$1"' EXIT
trap 'exit 1' HUP INT TERM
mkfifo "$1/requests" "$1/replies"
exec 3<>"$1/requests" 4<>"$1/replies"
printf 'ready\n'
cat <&3 &
reader=$!
trap 'kill "$reader" 2>/dev/null || :; rm -f "$1/requests" "$1/replies"; rmdir "$1"' EXIT
cat >&4"#;

const CLIENT: &str = r#"set -eu
test -p "$1/requests" && test -p "$1/replies" || exit 1
cat <"$1/replies" &
reader=$!
trap 'kill "$reader" 2>/dev/null || :' EXIT
trap 'exit 1' HUP INT TERM
cat >"$1/requests""#;

pub(super) struct Relay {
    path: String,
    shutdown: CancellationToken,
}

impl Drop for Relay {
    fn drop(&mut self) {
        self.shutdown.cancel();
    }
}

impl Relay {
    pub(super) fn server(&self) -> McpServer {
        McpServer::Stdio(McpServerStdio::new("openbitfun", "bash").args(vec![
            "-c".into(),
            CLIENT.into(),
            "openbitfun".into(),
            self.path.clone(),
        ]))
    }

    pub(super) async fn start(connection: &str, slot: Arc<Slot>) -> OpenBitFunResult<Self> {
        let manager = get_remote_workspace_manager()
            .ok_or_else(|| OpenBitFunError::service("SSH workspaces are unavailable"))?
            .get_ssh_manager()
            .await
            .ok_or_else(|| OpenBitFunError::service("SSH manager is unavailable"))?;
        let path = format!("/tmp/openbitfun-acp-{}", Uuid::new_v4());
        let command = format!("bash -c {} openbitfun {path}", shell_escape(HOST));
        let transport = manager
            .open_workspace_stdio(connection, &command)
            .await
            .map_err(|e| {
                OpenBitFunError::service(format!(
                    "Cannot start the SSH ACP delegation channel: {e}"
                ))
            })?;
        let (mut writer, reader, mut stderr, _, completion) = transport.into_parts();
        let mut reader = BufReader::new(reader);
        let mut ready = [0u8; 6];
        tokio::time::timeout(std::time::Duration::from_secs(10), reader.read_exact(&mut ready))
            .await.ok().and_then(Result::ok).filter(|_| &ready == b"ready\n")
            .ok_or_else(||OpenBitFunError::service("Cannot prepare ACP delegation on the SSH target. Check bash, mkfifo and write access to /tmp."))?;
        let shutdown = CancellationToken::new();
        let cancel = shutdown.clone();
        tokio::spawn(async move {
            let mut sink = tokio::io::sink();
            tokio::select! {
                _ = cancel.cancelled() => {}
                _ = tokio::io::copy(&mut stderr, &mut sink) => {}
                result = serve(&slot, &mut reader, &mut writer) => {
                    if let Err(error) = result {
                        warn!("SSH ACP delegation channel closed: {error}");
                    }
                }
            }
            let _ = writer.shutdown().await;
            let _ =
                tokio::time::timeout(std::time::Duration::from_secs(2), completion.wait()).await;
        });
        Ok(Self { path, shutdown })
    }
}

async fn serve(
    slot: &Slot,
    reader: &mut (impl AsyncBufRead + Unpin),
    writer: &mut (impl AsyncWrite + Unpin),
) -> std::io::Result<()> {
    let mut line = Vec::new();
    loop {
        line.clear();
        if (&mut *reader)
            .take(64 * 1024 + 1)
            .read_until(b'\n', &mut line)
            .await?
            == 0
        {
            return Ok(());
        }
        if line.len() > 64 * 1024 || line.last() != Some(&b'\n') {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "Invalid ACP delegation frame",
            ));
        }
        let request: Value = serde_json::from_slice(&line)?;
        if let Some(response) = dispatch(slot, &request).await {
            let mut bytes = serde_json::to_vec(&response)?;
            bytes.push(b'\n');
            writer.write_all(&bytes).await?;
            writer.flush().await?;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn workspace_stdio_obeys_turn_scope_and_request_limit() {
        let mut input = &br#"{"method":"notifications/initialized"}
{"id":4,"method":"tools/list"}
{"id":5,"method":"tools/call","params":{"name":"ListAvailableAgents"}}
"#[..];
        let mut output = Vec::new();
        let slot = Slot::default();
        serve(&slot, &mut input, &mut output).await.unwrap();
        let replies: Vec<Value> = serde_json::Deserializer::from_slice(&output)
            .into_iter()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(replies.len(), 2);
        assert_eq!(replies[0]["id"], 4);
        assert_eq!(replies[0]["result"]["tools"][1]["name"], "AgentSpawn");
        assert_eq!(replies[1]["result"]["isError"], true);
        let oversized = vec![b'a'; 65537];
        assert!(serve(&slot, &mut &oversized[..], &mut output)
            .await
            .is_err());
    }
}
