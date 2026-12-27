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
| `crates/remote-server/` | One native Rust executable managed by systemd. Terminate TLS, authenticate devices, route messages, track presence and deliver minimal notification signals. SQLite for durable identity and pairing metadata. |
| `mobile/` | Flutter Android app, AOT release build. Native mobile interaction over structured events, not a terminal emulator or screen mirror. |

Each instance on a remote-enabled computer connects outbound. Pair a computer once per OS user; pairing enables remote access for that OS user's OMP instances and exposes all running and future instances on that computer to both identities, with no per-instance opt-in. Existing running instances register when remote is enabled without restarting or creating duplicate sessions. When remote is disabled for the computer, none of its instances register, connect or poll in the background. The desktop exposes no inbound listener, shell, general filesystem API or local OMP socket to the network. Its optional project-file picker is a narrow read-only directory listing rooted at the active session cwd, available only to the owner or an approved controller; it rejects traversal and paths resolving outside the root, returns no contents, and hides stored project memory from collaborators.

Use `wss://<public-ip>` on TCP 443, with a publicly trusted certificate whose IP subject alternative name matches the configured address. No domain, VPN or home port forwarding required. Use an [ACME client supporting short-lived IP certificates](https://letsencrypt.org/2026/03/11/shorter-certs-certbot) with automated renewal, service reload and expiry alerts. Allow TCP 80 for HTTP-01 validation; serve no app traffic there. SSH is for maintenance only. No additional public ports, TLS bypass, reverse proxy, container or external database required.

The operator supplies the address at activation. Keep the actual address, credentials, codes and signing material out of source control and build defaults.

## Enrollment and trust

1. The operator issues one high-entropy activation code per person, delivered privately and bound to that person's identity slot. No public signup, phone number or email. There are two identity slots, not two device slots.
2. First launch on a phone or computer: `服务器地址` · `激活码` · `用户名` → `激活设备`. The phone and computer for an identity use the same activation code. Redeem atomically over TLS. Rate-limit attempts, expire activation codes, store only verifiers and never log codes. A display name is not an identity. Reuse, including concurrent redemption, binds the device to the same identity and cannot create another identity or bind a device to the other identity.
3. Bind each device credential to the identity; store it in platform secure storage and reconnect automatically. A replacement code for an existing identity must not create a third identity. Support listing and revoking devices, including a lost phone without access to it.
4. On the computer, initiate pairing in OMP. The computer creates a short-lived QR challenge or one-time code bound to its identity and device credential. An activated phone of the same identity scans the QR or enters the code, verifies the computer and confirms ownership; a phone of the other identity cannot bind the computer. Show the resulting owner on both devices. Expired, cancelled or replayed challenges cannot bind a computer.

Session content travels over TLS to the relay; no separate end-to-end encryption layer is required. The relay keeps only bounded in-flight buffers and no server transcript, attachment archive or offline command queue. Do not put message bodies, secrets or project paths in logs or push payloads. Device revocation closes active access and prevents future delivery; it cannot retract content already read.

## Visibility and control

An **instance** is one running OMP process with a unique lifetime ID, not just a PID. A **session** is the conversation currently selected there. A **computer** belongs to one user. Both users see all instances on paired, remote-enabled computers, grouped by owner and computer. The owner should understand at enrollment that shared reading covers every running and future instance on the computer, including conversation history, tool output and diffs, which may contain sensitive information. Preserve local redactions; never export hidden reasoning, credentials from internal state or unrelated files.

| Action | Owner | Other user by default | With this session open | With an approved grant |
| --- | --- | --- | --- | --- |
| Read visible transcript, live output, tools, TODO, Goal and subagent status/results | Yes | Yes | Yes | Yes |
| Send text/images, steer, queue, interrupt, answer Ask, change model/effort | Yes | No | Yes, in this session | Yes, in the approved session |
| Create a new session in an online instance's current project | Yes | No | No | Yes; the grant continues to the new session |
| Launch an independent background instance on a locally authorized computer | Yes | Request one launch from the owner | Same one-launch approval required | Same one-launch approval required |
| Open or close the owner's session, approve control, revoke grants or manage the owner's devices | Yes | No | No | No |

**Control flow:** The owner can open or close control for the currently selected session from phone or desktop. An open session is clearly marked on both sides. Any already-authorized device of the other user can take control through `接手`; while open, it is granted immediately without an owner approval prompt. Closing the session revokes grants created by open mode and stops their pending actions. Open mode never carries to another session or replacement instance.

When the session is closed, retain the manual flow: `旁观模式` → `申请控制权` → `等待批准` → `已获控制权` or back to read-only. Show the requester, computer, project, session and requested action on the owner's phone and desktop. The owner chooses `允许 10 分钟`, `允许至本次会话结束` or `拒绝`. Only an explicitly approved grant can invoke the in-session `/new` action, which stays in the instance's current project.

- Bind each grant to the requester device, owner, instance lifetime and session. Open-mode grants are bound only to the currently open session; manually approved grants retain their chosen expiry and can carry to a session created under that grant. Show the active collaborator, grant source and remaining validity on both sides. The owner can `收回控制权` immediately. Attribute remote actions to their actual sender.
- The desktop is authoritative. Verify identity, grant, scope and freshness **at execution**, including queued actions. Only owner devices can approve. A request is not a grant; no response, expiry or conflicting stale approval means no new authority. Resolve duplicate decisions once.
- End access on revocation, expiry, device removal, owner session switch/end or instance exit. A new session created by the collaborator under an explicitly approved grant inherits that grant under the same expiry rule. On reconnect, show read-only until the desktop confirms current rights. Never transfer grants to a replacement process. Revocation prevents subsequent actions; it does not undo completed operations.
- A control grant allows instructing an agent with the owner's local tool permissions. Keep existing local safeguards.

## Background instances and local attachment

On a paired, remote-enabled computer, the local operator starts `omp privilege` in an interactive terminal and authorizes that run through polkit. The launcher offers the current project by default, or the projects explicitly selected on that computer. These choices constrain the initial working directory; the agent runs with the operator's normal user permissions.

While the launcher is online, `＋` on the phone's `实例` page can start a separate instance even when the computer has no open sessions. The phone selects the computer, project, model and effort from the advertised options. The other user's request identifies the exact launch for the owner to approve or deny. Approval is single-use and does not grant control of the new session. Stopping the launcher withdraws the offer and cancels pending requests. Existing instances continue running.

`omp attach` lists live background instances for the local OS user. `omp attach <id>` connects directly to one. The terminal and phone share the same running session, including in-flight tools and subagents. `/detach` or closing the attached terminal leaves the instance running; `/quit` ends it after confirmation. `/resume` remains a history operation.

## Live session behavior

- The list subscribes to lightweight presence and status changes only. Opening a session fetches a recent snapshot and live deltas; page older visible history from the computer on demand. Stop detail delivery when leaving the view. Fetch attachments on demand with size limits.
- Session snapshots and live deltas include the current Imagine state and an actor-scoped catalog of supported structured actions. The phone may invoke those actions, never arbitrary slash-command dispatch. Imagine mode remains owner-only because it enables cross-project memory access; owner changes are acknowledged, and local `/imagine` toggles plus the `imagine://build` handoff update the same live state.
- The project-file picker requests bounded, paginated entry names relative to the active session cwd. The desktop rechecks subscription and control authorization, session freshness, and path confinement on every request; symlink targets outside the project root are inaccessible. Selecting a file sends a quoted project-relative `@path` token (for example, `@"./src/a file.ts"`) through the existing message path, so the normal session prompt handling—not the picker route—reads its contents.
- Order events per session. Resume from the last acknowledged position or replace with a fresh snapshot on a gap. Reconcile in-progress text and tool blocks in place. Bound queues for slow readers; resync instead of blocking local work or growing memory without limit.
- Give actions unique IDs and show pending, accepted or rejected state based on desktop acknowledgments. Never silently retry an uncertain mutation as a new action. Reject stale session targets and already-resolved forms. If the owner answers an Ask locally, the phone closes that form too.
- Distinguish `插话`, `排队发送` and `停止` using OMP's own semantics. A typed message is not a guaranteed interrupt. In-session `/new` respects local busy-state rules; starting a separate instance requires an online launcher.
- On network loss, mark stale/offline state, disable mutations and reconnect with backoff. Never replay offline controls. The computer remains the source of history and continues operating if the relay fails.

## Android interface

Use Chinese UI copy, Catppuccin Mocha colors and OMP's information hierarchy. Use readable proportional text for prose, monospace for code, touch-sized actions, accessible status labels and proper keyboard insets. Do not render ANSI, terminal grids, ASCII borders or a virtual keyboard of terminal shortcuts.

- **`实例`** — `全部 / 我的 / <对方用户名>`, grouped by computer. Show online state, project, session title, `工作中 / 等待回答 / 空闲 / 离线`, model and effort, elapsed time, context usage and subagent count when available. Make waiting items easy to find.
- **Session** — owner and computer in the header, conversation in the center, compact model/context/token-rate band above the composer. Render Markdown, highlighted code, diffs and collapsible tool calls with live status. Preserve scroll position when reading earlier output; offer jump to latest. In read-only mode replace the composer with the request control, not a disabled terminal.
- **Actions** — attach images, send or steer, queue, stop, change model/effort and create a session. Render Ask as actual Flutter controls with the original choices, defaults and validation. Unsupported forms remain actionable on desktop rather than submitting guessed answers.
- **Agent Hub** — open subagent details and results, TODO and Goal progress without losing the parent conversation. Viewing a child does not grant independent control over it.
- **Android notifications** — after sign-in, an Android foreground service keeps the relay connection available in the background by default. Its ongoing notification shows connection status. Task completion, Ask waiting, control requests and decisions arrive directly over WSS and appear as system notifications, without a distributor or an in-app notification inbox. Tapping a notification opens the corresponding live session; stale requests cannot act. Settings let the user stop background delivery and choose event categories. Delivery depends on Android permitting the service and notifications, and on a live connection.
- **`设置`** — identity, server connection, paired devices, revocation and notification preferences. No server admin credentials on the phone.

## Resource budget

Target host: Debian 12 x86-64, 2 vCPU, 701 MiB visible RAM, 2 GiB swap and 30 GiB disk. Prefer native code on the relay; reuse the existing OMP runtime on desktop. No model inference, transcript indexing or media transcoding on the VPS.

The relay must stay lightweight on this host: event-driven I/O, coalesced streaming deltas, bounded buffers and no periodic application-state polling, so idle memory and CPU remain low and slow readers resync instead of blocking local work or growing memory without limit.
