# Changelog

What changed in TesaWorks, newest first. The app shows this after an update and in **Help → About TesaWorks**.

## 0.9.1 - 2027-01-01

- **Computer control is on by default.** Agents can ask to see the screen, click and type without a visit to the settings first. You still approve every request. If you switched it off yourself, it stays off: **Settings → Computer**.
- **It says what open panels need.** When you switch computer control on, the settings tell you that panels which are already open need a restart, and how to do it.
- **One request, one window.** A request to use your computer appeared twice while TesaWorks was in front. The small window now opens only when you are in another app, closes when you come back, and uses your colour theme.
- **File paths that continue on the next row open again.** After a panel was resized, both halves of such a path could stop working in Codex terminals. Paths broken after a hyphen, or spread over three or more rows, work too.

## 0.9.0 - 2027-01-01

- **Folders on the other computer.** A paired computer now shows your panels in your folders, with their names, colours and order, and follows when you move or rename something. Both computers need this version; otherwise you see one flat list as before.
- **Connections come back by themselves.** Either computer can reconnect, a new address is found and saved, and after one of them forgot the other, **Reconnect** asks for approval again. A slow message no longer drops the connection.
- **Lost messages are reported.** When a message waited for a panel that was then closed, the agent that sent it is told so.
- **Long Claude chats show everything.** With more than 500 messages, only about the first 30 could be reached.
- **Stop button in Claude chats.** You can also scroll up while an answer is being written, and a permission question stays until your answer has arrived.
- **Preview opens where you clicked,** also in a separate window. Undo and Retry return to the last page, renamed tabs keep their name, and mail links no longer break the page.
- **Panels appear where you expect them.** A new panel is no longer hidden behind a maximized one, a tool dragged out of a folder cannot get stuck, and a folder moved to another window closes in the old one.
- **Terminals do not freeze on a large paste,** and one waiting tool no longer holds back the other tools of an agent.
- **Correct prices** in Analytics for Fable 5.2, Opus 5.6, Sonnet 5.6, Sonnet 5.5 and Haiku 5.5. Its dates also move on after midnight.
- **Loading a workspace file** keeps what new panels may do if the file is from an older version, and frees the memory of the panels it replaces.

## 0.8.0 - 2027-01-01

- **Unused panels really go to sleep.** Moving the mouse over a terminal no longer counts as unsent text, an old turn that never ended no longer keeps a panel awake, and Antigravity terminals sleep too. The time is still one hour, and waking continues the same conversation.
- **Panels with something running stay awake.** A panel that runs a server, a tunnel or another program is not put to sleep, because that would end it.
- **See why panels are awake.** Click **RAM** in the status bar: it lists what keeps them from sleeping, such as unsent text or a server.
- **Claude tools only where you need them.** Claude starts each of its tool servers in every panel. In **Settings → Claude tools** you can keep one to the panels you choose, and put it back at any time.
- **Less work in the background.** A chat that is being written redraws only its last part, hidden terminals send their output less often, and the closed office, browser panels and autosave rest more. In our test with 26 agents, the window needed less than half the processor time.
- **Faster usage numbers.** After the first look, Analytics reads only the new lines of your conversations instead of whole files again.
- **Nothing left behind.** Closing a panel always ends its agent, and the Codex and OpenCode servers end with TesaWorks even after a crash.
- **Antigravity's questions are left to you.** A message from another panel waits while Antigravity asks something, such as whether you trust a folder. Before, it could have answered the question.
- **F5 in a separate window** no longer leaves it empty.

## 0.7.1 - 2027-01-01

- **Chats keep what you typed.** Queued messages and attached images in a Claude chat stay when you click another panel, and the queue is sent even while the panel is out of sight. Text you type while Codex takes a message is no longer erased, and a message that could not be sent comes back.
- **Ctrl+Tab in separate windows** moves the keyboard too. Before, typing still went to the previous panel.
- **The CLAUDE.md editor works.** It opens the file of the focused panel's folder and your own `~/.claude/CLAUDE.md`, shows errors, and does not overwrite changes an agent made meanwhile. Ctrl+S no longer opens **Save workspace** as well.
- **Websites cannot replace the TesaWorks window.** Some links in chats could load a website into the app itself. They now always open in your browser.
- **Safer connections between computers.** You see the other computer's name and fingerprint before a request is sent. **Decline** is selected when a request appears, so Enter cannot accept it by accident, and a computer you disconnected has to ask again.
- **Preview in Downloads or your home folder** gives a page only the files next to it, not everything below.
- **Screen control requests expire** ten minutes after the agent last asked, and reloading the window no longer takes control away from a working agent.
- **Settings show only what works.** Pages that did nothing are gone. **Hooks** now lists your Claude hooks and opens the settings file, because saving from here wrote a wrong format.

## 0.7.0 - 2027-01-01

- **New Preview panel.** Web pages, HTML files, video, sound, pictures, PDF and text open inside TesaWorks in the same browser engine as Edge and Chrome. Add it with **+ → Preview**, or click a file path in a chat or terminal. Ctrl+click still shows the file in its folder.
- **Full controls.** Address bar, back, zoom, find, phone and tablet width, developer tools, and reload when a file is saved. The player has speed, loop, frame step, subtitles and pop out; pictures have zoom, rotate and next/previous.
- **One panel, used again.** The next preview replaces the last one unless you pin it. A hidden preview without sound goes to sleep, and closing the last one frees its memory.
- **Agents can offer a preview.** A small card appears in the agent's panel and nothing opens until you click it. Change this in **Settings → General**.
- **New panels allow everything.** New Claude, Codex and Antigravity panels work without asking for permission, and your saved defaults were changed to match. Open panels keep their own setting. To be asked again, change the defaults in **Settings → General** and **Settings → Antigravity**.
- **Local pages stay in their folder.** A page cannot read files outside its own folder unless you allow the project, and never hidden files such as `.env`.

## 0.6.0 - 2027-01-01

- **Computer control needs no setup.** The desktop controller now comes with TesaWorks. Turn it on in **Settings → Computer**; your own copy still works too.
- **Agents can ask you for a code.** When a job needs something only you know, such as an SMS code or a choice, a small window asks for it and the job goes on. TesaWorks types codes and passwords in itself and does not tell the agent.
- **Permission requests come to you.** If another app is in front, the request to use your computer appears above it.

## 0.5.3 - 2027-01-01

- **What's new after an update.** TesaWorks shows this list once after each update. You can turn that off, and read it any time in About.
- **Antigravity sign-in is found again.** Newer versions of `agy` save the sign-in under a new name, so TesaWorks said "Not signed in" although you were.
- **Websites in panels are better isolated.** A page opened as a web app can no longer ask TesaWorks for files on your PC.

## 0.5.2 - 2027-01-01

- **Messages from other panels wait while you type.** They go in one by one after you send or clear your text, or answer an open question.
- **You see how many are waiting.** A small notice shows the count, with a **Deliver now** button.

## 0.5.1 - 2026-12-31

- **Go from a board note to its panel.** Each Agent Board note shows the session that wrote it under **Mark done**. Click it to open that panel, also inside folders.

## 0.5.0 - 2026-12-30

- **Agents can use your computer, if you allow it.** One panel at a time, after you approve it, with a Stop button in the status bar.
- **Update and restart from About.** Your workspace is saved and TesaWorks reopens by itself. It asks first when a panel is working or holds unsent text.
- **No more black window.** If the display process crashes, the window is rebuilt and your agents keep running.
- **Faster terminals.** They are drawn with the graphics card. You can turn this off in Settings.

## 0.4.9 - 2026-12-28

- **Servers window.** See what each panel left running, preview local sites, and stop what you no longer need.
- **Tabs can be reordered.** A line shows where a tab will land. Only the middle of a folder tab puts it inside.
- **Folder colours work.** **Change Color** opens a colour picker.
- **Steadier panels.** Moving, opening or closing a panel no longer reshuffles the others.

## 0.4.8 - 2026-12-21

- **Sudoku.** Five levels, hints in English and Turkish, and daily puzzles.

## 0.4.7 - 2026-12-14

- **Safer workspaces.** Local model chats survive a restart, and a damaged workspace file is refused instead of loaded.
- **Agent Board notifications,** resizable side panels, and improvements to Wrapped.
