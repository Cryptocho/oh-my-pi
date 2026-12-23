# OMP Remote

**Scope:** Android companion for two people sharing visibility into live OMP instances across their computers. This is a design specification, not a deployment record.

> 两个人可以互相查看对方的实例但是控制对方的实例需要另一个人批准
>
> flutter上不要做成终端，但是可以参考omp的tui布局

## The experience

Leave a task running in the desktop TUI. Open the phone, find the same computer, project and session, and see the latest tool result and the response still streaming. Interject from the phone. The desktop shows that message and continues in the **same session**, with its existing context, tools, working directory and subagents. Closing the app or losing the network never stops local work.

The other person can follow along live. They cannot even send a message until the owner approves control. Approval adds a collaborator; it never locks out the owner.

## Components and deployment

| Location | Responsibility |
| --- | --- |
| `packages/coding-agent/src/remote/` | Opt-in integration inside interactive OMP. Register live instances, project structured session events, validate permissions and invoke the same actions as the TUI. No separate desktop install. |
| `crates/remote-server/` | One native Rust executable managed by systemd. Terminate TLS, authenticate devices, route encrypted messages, track presence and deliver minimal notification signals. SQLite for durable identity and pairing metadata. |
| `mobile/` | Flutter Android app, AOT release build. Native mobile interaction over structured events, not a terminal emulator or screen mirror. |

Each enabled instance connects outbound. Pair a computer once per OS user; existing running instances must be able to opt in without starting duplicate sessions. Disabled means no remote registration, connection or background polling. Never expose a desktop listener, generic shell, arbitrary filesystem API or local OMP socket to the network.

Use `wss://<public-ip>` on TCP 443, with a publicly trusted certificate whose IP subject alternative name matches the configured address. No domain, VPN or home port forwarding required. Use an [ACME client supporting short-lived IP certificates](https://letsencrypt.org/2026/03/11/shorter-certs-certbot) with automated renewal, service reload and expiry alerts. Allow TCP 80 for HTTP-01 validation; serve no app traffic there. The existing cloud rules for 80/443 suffice; check host rules and port ownership before deployment. SSH is for maintenance only. No additional public ports, TLS bypass, reverse proxy, container or external database required.

The operator supplies the address at activation. Keep the actual address, credentials, codes and signing material out of source control and build defaults.

## Enrollment and trust

1. The operator issues one high-entropy, single-use activation code per person, delivered privately. No public signup, phone number or email. There are two identity slots, not two device slots.
2. First launch: `服务器地址` · `激活码` · `用户名` → `激活设备`. Redeem atomically over authenticated TLS. Rate-limit attempts, expire unused codes, store only verifiers and never log codes. A display name is not an identity. Reuse, including concurrent redemption, cannot create a second binding.
3. Bind the phone's device key to the identity. Reconnect automatically using device credentials held in platform secure storage. A replacement code for an existing user must not create a third user. Support listing and revoking devices, including a lost phone without access to it.
4. On the computer, initiate pairing in OMP. The activated phone scans a short-lived QR challenge or enters a one-time code, verifies the computer and confirms ownership. Show the resulting owner on both devices. Expired, cancelled or replayed challenges cannot bind a computer.
5. Use established end-to-end authenticated encryption for session content, commands, approvals and attachments in addition to TLS. Bind trusted keys during pairing and verify the two users' fingerprints out of band before first sharing. Do not silently trust replacement keys supplied by the relay. Specify the library, key verification and recovery flow before implementing enrollment; do not invent a cipher or key exchange.

The relay may see routing metadata (opaque IDs, presence, delivery timing and sizes), not plaintext conversations. Keep only bounded in-flight buffers; no server transcript, attachment archive or offline command queue. Do not put message bodies, secrets or project paths in logs or push payloads. Device revocation closes active access and prevents future delivery; it cannot retract content already read.

## Visibility and control

An **instance** is one running OMP process with a unique lifetime ID, not just a PID. A **session** is the conversation currently selected there. A **computer** belongs to one user. Both users see all enrolled, enabled instances, grouped by owner and computer. The owner should understand at enrollment that shared reading includes conversation history, tool output and diffs, which may contain sensitive information. Preserve local redactions; never export hidden reasoning, credentials from internal state or unrelated files.

| Action | Owner | Other user by default | With active grant |
| --- | --- | --- | --- |
| Read visible transcript, live output, tools, TODO, Goal and subagent status/results | Yes | Yes | Yes |
| Send text/images, steer, queue, interrupt, answer Ask, change model/effort | Yes | No | Yes, in the approved session |
| Create a new session in an online instance's current project | Yes | No | Only by separate one-shot owner approval |
| Approve control, revoke grants or manage the owner's devices | Yes | No | No |

**Control flow:** `旁观模式` → `申请控制权` → `等待批准` → `已获控制权` or back to read-only. Show the requester, computer, project, session and requested action on the owner's phone and desktop. The owner chooses `允许 10 分钟`, `允许至本次会话结束` or `拒绝`. A new-session request instead names the target and asks for that action once. Creating a session does not grant access to control it.

- Bind each grant to the requester device, owner, instance lifetime and session. Show the active collaborator and remaining validity on both sides. The owner can `收回控制权` immediately. Attribute remote actions to their actual sender.
- The desktop is authoritative. Verify identity, grant, scope and freshness **at execution**, including queued actions. Never depend on disabled mobile buttons or relay routing for authorization. Only owner devices can approve. A request is not a grant; no response, expiry or conflicting stale approval means no new authority. Resolve duplicate decisions once.
- End access on revocation, expiry, device removal, session switch/end or instance exit. On reconnect, show read-only until the desktop confirms current rights. Never transfer grants to a replacement process or session. Revocation prevents subsequent actions; it does not undo completed operations.
- A control grant allows instructing an agent with the owner's local tool permissions. Keep existing local safeguards. Do not treat a control request as an ordinary Ask form that the requester can answer.

## Live session behavior

- The list subscribes to lightweight presence and status changes only. Opening a session fetches a recent snapshot and live deltas; page older visible history from the computer on demand. Stop detail delivery when leaving the view. Fetch attachments on demand with size limits.
- Order events per session. Resume from the last acknowledged position or replace with a fresh snapshot on a gap. Reconcile in-progress text and tool blocks in place. Bound queues for slow readers; resync instead of blocking local work or growing memory without limit.
- Give actions unique IDs and show pending, accepted or rejected state based on desktop acknowledgments. Never silently retry an uncertain mutation as a new action. Reject stale session targets and already-resolved forms. If the owner answers an Ask locally, the phone closes that form too.
- Distinguish `插话`, `排队发送` and `停止` using OMP's own semantics. A typed message is not a guaranteed interrupt. Remote session creation uses a live instance, respects local busy-state rules and does not start arbitrary processes on an offline computer.
- On network loss, mark stale/offline state, disable mutations and reconnect with backoff. Never replay offline controls. The computer remains the source of history and continues operating if the relay fails.

## Android interface

Use Chinese UI copy, Catppuccin Mocha colors and OMP's information hierarchy. Use readable proportional text for prose, monospace for code, touch-sized actions, accessible status labels and proper keyboard insets. Do not render ANSI, terminal grids, ASCII borders or a virtual keyboard of terminal shortcuts.

- **`实例`** — `全部 / 我的 / <对方用户名>`, grouped by computer. Show online state, project, session title, `工作中 / 等待回答 / 空闲 / 离线`, model and effort, elapsed time, context usage and subagent count when available. Make waiting items easy to find.
- **Session** — owner and computer in the header, conversation in the center, compact model/context/token-rate band above the composer. Render Markdown, highlighted code, diffs and collapsible tool calls with live status. Preserve scroll position when reading earlier output; offer jump to latest. In read-only mode replace the composer with the request control, not a disabled terminal.
- **Actions** — attach images, send or steer, queue, stop, change model/effort and create a session. Render Ask as actual Flutter controls with the original choices, defaults and validation. Unsupported forms remain actionable on desktop rather than submitting guessed answers.
- **Agent Hub** — open subagent details and results, TODO and Goal progress without losing the parent conversation. Viewing a child does not grant independent control over it.
- **`通知`** — task completion, Ask waiting, control requests and decisions. Deep-link to the correct live instance; stale requests cannot act. For background delivery use an Android notification channel and a transport verified on the target phone. If push is unavailable, offer an explicit foreground connection with a persistent notification. Show delivery limitations; do not assume Google services or a permanently running background socket.
- **`设置`** — identity, server connection, paired devices, revocation and notification preferences. No server admin credentials on the phone.

## Resource budget

Target host: Debian 12 x86-64, 2 vCPU, 701 MiB visible RAM, 2 GiB swap and 30 GiB disk. Build release binaries off-host. Prefer native code on the relay; reuse the existing OMP runtime on desktop. No model inference, transcript indexing or media transcoding on the VPS.

Target **under 20 MiB idle relay RSS** and near-zero idle CPU. Measure rather than assume: after warm-up with two phones and ten connected idle instances, report RSS and mean CPU over five minutes. Then stream concurrent tool output and images with one slow reader; record peak RSS, CPU, traffic and recovery after disconnect. Coalesce streaming deltas, use event-driven I/O and bounded buffers, and avoid periodic application-state polling. Report misses before adding infrastructure.

## Delivery and acceptance

Use two identities and two computers, an Android release build on the physical Redmi Note 12 Turbo and a second isolated client. Test outside the desktop LAN as well as locally. Use synthetic conversations for access-control tests.

1. **Connection and pairing.** Connect by IP with normal certificate validation. Demonstrate renewal and reload, reject an invalid certificate, race two redemptions of one code, pair multiple computers and revoke a live device. Verify a disabled OMP makes no remote connection.
2. **Same-session proof.** Start work in the TUI, watch a partial response and tool result on Android, interject, then continue at the desktop. Verify one ordered conversation, the same session ID and no duplicate work. Switch between two instances on one computer without mixing streams.
3. **Two-person proof.** B reads A's live session. Attempt a direct unauthorized message, interrupt and Ask answer; none changes desktop state. Deny a request, then approve one. Verify visible attribution, owner override, timeout, revocation while queued, stale approval, session switch, process restart and one-shot creation. Repeat with roles reversed.
4. **Mobile workflow.** Exercise image delivery, queue vs. steer, stop, model/effort, Markdown, diff expansion, Agent Hub, TODO/Goal and an Ask answered concurrently on phone and desktop. Only one answer takes effect. Verify Chinese layout with keyboard open and long output.
5. **Recovery and privacy.** Switch Wi-Fi to mobile data mid-stream, disconnect after sending but before acknowledgment, and restart the relay. Local work continues; no duplicate command, silent grant or missing final output. Check relay storage, logs and notification payloads for plaintext content. Verify background notification delivery and deep links with the phone locked.
6. **Deployment evidence.** Record resource measurements, TLS renewal status, listening ports and the tested client versions. Verify no new public ports, no desktop inbound rule and no dependency on a domain. Record limitations explicitly; a mock-only run is not a field test.
