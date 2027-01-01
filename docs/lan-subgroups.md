# LAN remote subgroups

TesaWorks can pair directly with another TesaWorks installation on the same private IPv4 subnet. Each
computer appears in the other's workspace as a group containing its currently open agent
panels. The agents continue to run on the computer that owns them; only panel metadata, recent
conversation reads, terminal output, message delivery, and explicit user terminal input cross the connection.

## Folders (0.9.0)

Install **0.9.0 or newer on both computers**. The computer's group then contains the same folders as
on its owner's screen, nested ones included, with their names, colours and order. They are
ordinary groups: open them, use their tabs and the path bar. Renames, moves, new and removed folders
on the owner's computer appear by themselves, also while you are inside the folder. If either
computer has an older version, all panels appear in one flat list as before.

The arrangement belongs to the owner. It cannot be rearranged from the other computer. Closing a
folder there hides its panels only there, like closing a panel, until **Restore closed panels**.
Folders without anything to share and the groups of other paired computers are not sent.

The folder list is an optional part of the existing `Registry` message, so the protocol version did
not change. The receiver limits its size, and ignores folders that repeat, form a circle or name
unknown panels (`src-tauri/src/lan/protocol.rs`, `src/lib/sharedFolders.ts`).

## Shared terminal sessions (0.4.5)

Install **0.4.5 or newer on both computers**. A remote terminal is a local xterm renderer attached
to the same running PTY on its host. It does not start another agent or capture images. After one
initial VT checkpoint, the host sends ordered output bytes and resize events. Idle reads wait for
new output and return only a small cursor acknowledgement; they do not repeatedly serialize history.
If a connection drops, a parser is replaced, or the bounded output journal overflows, the reader
requests a fresh checkpoint rather than rendering an incomplete tail. Partial escape sequences,
ANSI colors, cursor position, alternate screens and local scrollback are retained.

The focused remote panel negotiates its available rows and columns with the host. A shared PTY has
one logical size: clicking or typing on the host returns size control to it, and clicking the remote
terminal takes it back. Other views retain the same logical grid and can scroll. Small inactive
previews never continuously resize the PTY. A remote size lease expires after five seconds without
renewal; closed, hidden or disconnected viewers cannot permanently hold it. Resize requests are
scoped to the authenticated connection and current PTY lifetime, just like direct input.

The **conversation history** button on terminal headers reads up to 100 recent messages separately
from the live terminal, including with older hosts. Large messages are expandable and older messages
are shown on demand. The terminal keeps running while history is open. Old hosts keep their legacy
terminal view and show an update notice; receiving an absent capability is never interpreted as
permission to send a new protocol extension. Pairings and saved conversations survive the update.

## Panel views and updates (0.3.7)

Install 0.3.7 or newer on **both computers** for terminal sharing. Terminal panels now show the
host's actual terminal screen, including ANSI colors, cursor position and alternate-screen programs;
chat panels continue to show their transcript. An older host produces an update message instead of
silently displaying its terminal as chat. Existing pairings remain valid.

Terminal screens refresh while connected, including when the host switches into another group.
The viewer preserves the host's rows and columns; smaller tiles can scroll without resizing the
host's terminal. Recent scrollback is included (up to 2,000 lines, reduced to fit the encrypted frame).
A terminal that has never started must first be opened on its host.

## Direct terminal input (0.4.3)

Install 0.4.3 or newer on **both computers**. Remote chat panels retain their transcript and message
composer. Remote terminal panels retain the host's xterm screen and accept typing, Enter, arrows,
control keys and paste directly, with no extra message box. Paste respects the host's bracketed-paste
mode and does not append Enter. Ctrl+C copies a selection or interrupts if nothing is selected;
Ctrl+V/Shift+Insert paste. TesaWorks's assigned Ctrl+number/Alt+number shortcuts stay local.

Human chat messages are delivered verbatim, without a `[panel-message ...]` header. Agent-to-agent
messages still include their sender and hop metadata and retain their existing approval restrictions.
Older hosts advertise no input capability and remain read-only with an update notice; the viewer
does not fall back to sending terminal keystrokes as chat messages. Existing pairings stay valid.

Input uses an ordered, bounded queue and is scoped to the connection and exact host PTY lifetime.
Disconnecting, closing the viewer or replacing a host PTY discards unsent input. A failed or timed-out
input acknowledgement stops the queue without retrying; check the host screen, then click Refresh
before continuing. xterm-generated device-query replies and focus reports are never sent back as
user input. The host remains responsible for terminal dimensions and rendering.

Panel lists include the whole workspace across navigation levels. Group changes and continuous
streaming cannot postpone roster publication indefinitely; failed updates are retried. Disconnected
peers retain their last known panels, and an authoritative empty roster removes closed panels.
Remote groups are reattached after workspace restore and appear at root when discovered while
the user is viewing another group.

In 0.3.8, the **×** button on a remote tile or tab closes that view **only on this computer**. It does not
stop the host's terminal/chat, send a close command, disconnect the peer, or affect other viewers.
Locally closed panels stay hidden across roster refreshes, reconnects and TesaWorks restarts.
Use **Settings → Local Network → Restore closed panels** under the paired computer to show them
again. New host panels still appear automatically.

In 0.3.9, group cards, tabs and context menus also offer **Close group**. Closing a remote group
hides the entire computer and all its panels locally, including newly announced panels, until you
select **Restore closed group** in Local Network settings. Pairing and the host's sessions are
untouched. Closing a regular local group now closes its panels and nested groups rather than
ungrouping them; any remote groups inside it are only hidden locally.

## Connecting

1. Click **+** and choose **Local PC**, or open **Settings → Local Network**.
2. Enter the other computer's LAN IP address (shown under **Local Network** on that computer) and
   select **Send request**. TesaWorks shows the name and fingerprint of the computer that answers
   there and asks nobody until you confirm them. It warns when another computer was paired at that
   address before.
3. The other computer shows a **Connection request** prompt with the requester's name, address, and
   device fingerprint. Selecting **Approve** pairs both computers; **Decline** or two minutes of
   silence rejects the request.
4. If Windows Firewall asks, allow TesaWorks on **Private networks** only.

After a successful connection, TesaWorks brings that computer's group into focus, including when
the picker was opened inside another group or the computer's group was closed locally. Panels
closed individually remain hidden until you restore them. Offline saved computers offer both
**Reconnect** and **View offline**; failed connections keep the picker open with an error.

**Share on local network** is on by default and is what lets a computer receive requests. It is
turned on automatically on the requesting side too, because the two computers reconnect to each
other later. Turning it off stops the listener and disconnects paired computers.

The first connection uses a Noise XX handshake, so both computers learn each other's static public
key before the request is shown. Both people can compare fingerprints: the requester before sending,
the approver in the prompt. TesaWorks then stores its private device identity in the
operating-system keychain and pins the other computer's public key. Later connections use a Noise IK
handshake and need no approval, and a computer with the wrong key cannot impersonate a paired device.
After **Disconnect** a computer is no longer let in by itself, however it connects: it has to ask again.

**Decline** has the keyboard focus in the request prompt, so that Enter typed for something else never
lets a computer in. Unapproved computers can send one message of up to 1 MiB, have one request at a time
and five together, and are dropped when they stay silent during connecting.

## Network boundary

The listener uses the fixed TCP port `43721`. Before any handshake, TesaWorks verifies that the source
address belongs to one of the computer's directly connected private IPv4 subnets. Outgoing addresses
are checked by the same rule. TesaWorks does not use its account relay, multicast discovery, UPnP,
port-forwarding, or any external service for this feature.

Connections carry length-bounded, encrypted protocol frames. Remote panels use device-qualified IDs,
which keeps identical panel names and IDs unambiguous. Direct peers are never forwarded through a
third TesaWorks computer.

## Connection recovery

Local Network settings report whether TesaWorks is actually listening, separately from the sharing
toggle. If port 43721 is occupied, the error remains visible with **Retry listening**; TesaWorks also
retries automatically. Windows LAN sockets are non-inheritable so an agent subprocess cannot keep
the listener alive after TesaWorks exits. An orphaned helper from an older build may still need closing
once to release a port it already inherited.

Connection replies and events carry ordered status revisions. A delayed reply cannot replace a newer
terminal capability registry or hide an incoming approval request. Periodic status checks recover
missed events. While a peer's capabilities are loading, the viewer shows **Checking terminal access**;
it only shows the read-only notice once that peer's registry actually says input is unsupported.
Reconnects to already paired computers do not show a new approval prompt.

Since 0.9.0 either computer may open the connection again. Both send a sign of life every 5 seconds and
drop a connection that was silent for 15. The address a paired computer last connected from is saved, so
a changed IP address is found again as soon as one side reaches the other. A computer that was forgotten
or disconnected on the other side is told so and pauses for five minutes instead of trying every 5
seconds; **Reconnect** tries at once, and asks for approval if the other computer forgot it. Every panel
has its own queue for incoming messages, so a slow delivery neither drops the connection nor holds back
other panels.

A message that has to wait for the person at a terminal is answered with `"delivered": false`. If it is
lost later, because that terminal was closed for example, the sending panel gets a message about it.

On hosts older than 0.4.5, remote terminals still retain the host's actual rows and columns. A tiny
screen in a large panel means that host needs updating. Conversation history remains available.

## Access granted to a paired computer

A paired computer can list messageable open panels, see their provider/model/status/working-directory
metadata, read up to 100 recent transcript messages or the current terminal screen, and deliver a user message. Delivery goes through
the same local panel bus used inside one TesaWorks window, including Codex's automatic busy-turn queue.

From 0.4.3 onward, a paired computer's user can also control existing terminal panels directly,
including commands, interrupts and answers to terminal permission prompts. That can cause agents
or shells to access files and execute tools with the host user's permissions. Only pair computers
and people you trust with this access. There are no separate filesystem, credential, session-creation,
host-close APIs. Focused terminal viewers can negotiate PTY size; agent-to-agent messaging cannot
use that route, the raw-input route, or answer
approval prompts. Use **Disconnect** to stop access or **Forget** to revoke the pinned device key and
remove its subgroup; a forgotten computer must request approval again.

## Regression checks

`npm test` covers roster publication and group reconciliation. `tools/test-rust.ps1 -Stable` covers
legacy protocol reads and bidirectional encrypted terminal frames over isolated TCP sockets.
With `npm run dev` running, `node tools/test-lan-panels.mjs` uses independent browser contexts and
real xterm parsers to verify both providers, chat/terminal routing, hidden panels, reconnects, and
old-host errors. `node tools/test-lan-input.mjs` additionally exercises direct keys, Unicode/paste,
terminal-query suppression, capability gating, disconnect/restart, delivery failure and local close.
Browser tests mock native IPC and do not start agents or touch saved workspaces;
they do not replace a final test between the user's two physical computers.

`node tools/test-lan-stream.mjs` checks two independent xterm renderers streaming actual VT chunks,
focused resizing, local control takeover, idle payload size, partial escapes, Unicode, missing-event
recovery, disconnect/reconnect, hidden-host resize/remount, history, and legacy-host notices.

`node tools/test-lan-pair.mjs` starts two real, isolated TesaWorks computers on this PC, with their own
identities, settings and profiles, over the loopback address. It checks pairing, folders and their
changes, closing and restoring, a restart, Disconnect, Forget, a changed address and a lost message.
Start Vite and run `cargo build --manifest-path src-tauri/Cargo.toml --example lan_validation` first.

`cargo run --manifest-path src-tauri/Cargo.toml --example lan_pair_probe -- <private-ip>:43721`
exercises a real encrypted first-contact request using a disposable identity. **Decline** the
**TesaWorks LAN self-test** prompt on the host. The probe never reads panels or sends terminal input.
