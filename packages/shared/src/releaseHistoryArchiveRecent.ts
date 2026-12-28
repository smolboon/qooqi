import type { ChangelogEntry } from "./releaseHistory";

export const releaseHistoryArchiveRecent = {
  "2.7.1": {
    date: "Dec 27",
    features: [
      {
        id: "search-the-web-with-exa",
        title: "Search the web with Exa",
        description:
          "Ask your agent to look up a public API change or find recent documentation. Web search is off by default. Choose Turn on within 45 seconds of the first request to continue in the same turn. Qooqi sends nothing to Exa before you agree.",
      },
      {
        id: "choose-how-to-connect",
        title: "Choose how to connect",
        description:
          "Open Settings → Connectors → Web search with Exa. Free access works without an account and uses Exa’s rate limits. Choose Change access to sign in or use an API key. Start a new chat to give your agent access to additional Exa tools, including page fetching.",
      },
      {
        id: "keep-a-search-private",
        title: "Keep a search private",
        description:
          "Dismiss the prompt or turn search off and Qooqi remembers your choice. Exa may use searches to train its models. Qooqi blocks queries that contain recognizable secrets, contact details, financial identifiers, personal file paths or code blocks. Keep confidential information out of queries even with this filter.",
      },
      {
        id: "less-memory-during-heavy-sessions",
        title: "Less memory during heavy sessions",
        description:
          "In four alternating runs per build on a 48 GB M5 Pro Mac with a scripted Codex session, median peak memory fell from 2,869 to 2,126 MB. Startup memory fell from 1,170 to 802 MB and idle wake-ups dropped 49%. Results depend on your projects and hardware.",
      },
      {
        id: "long-chats-release-memory-sooner",
        title: "Long chats release memory sooner",
        description:
          "Qooqi releases Claude messages after reading them and clears finished prompt attachments for Cursor, Grok, Devin, Droid, Oh My Pi and Antigravity. OpenCode and Pi retain less tool output after each turn.",
      },
      {
        id: "clean-up-after-closing-work",
        title: "Clean up after closing work",
        description:
          "Chats with plans can leave the in-memory cache like other chats. Deleting a chat releases associated browser and device state. The editor, canvas and composer also release unused markers, fonts and image previews.",
      },
      {
        id: "open-files-and-diffs-while-qooqi-is-busy",
        title: "Open files and diffs while Qooqi is busy",
        description:
          "Large reads can wait up to 30 seconds instead of three before asking you to retry. Usage sync now counts one chat at a time so the server can handle other requests between queries. The counting rules stay the same.",
      },
      {
        id: "keep-terminal-output-moving",
        title: "Keep terminal output moving",
        description:
          "A busy terminal could freeze when output paused again just as it resumed. Qooqi now tracks that transition correctly. Abandoned sign-in terminals close after 30 minutes of inactivity.",
      },
      {
        id: "quit-without-waiting-for-a-reconnect",
        title: "Quit without waiting for a reconnect",
        description:
          "A window reconnecting as you quit could delay shutdown by up to 18 seconds. Qooqi closes remaining connections, cancels model catalog downloads and lets pending cache writes finish before exit.",
      },
      {
        id: "open-github-links-across-projects",
        title: "Open GitHub links across projects",
        description:
          "Set Open pull requests and issues to In Qooqi. A link in chat now opens in the matching project even if you are working in another folder. The current project takes priority. If no project matches or GitHub CLI is signed out, the in-app browser opens.",
      },
      {
        id: "read-signed-git-history-correctly",
        title: "Read signed Git history correctly",
        description:
          "With log.showSignature enabled, signature verification text could take the place of a commit subject or interfere with a commit range or file rename lookup. Qooqi now reads these records separately from signature output.",
      },
      {
        id: "see-when-a-codex-run-stops",
        title: "See when a Codex run stops",
        description:
          "Stopping a run now records the end of the turn even when Codex acknowledges the interruption before sending its final event. The chat can show that the run ended instead of leaving it unfinished.",
      },
      {
        id: "keep-a-swarm-proposal-from-blocking-chat",
        title: "Keep a swarm proposal from blocking chat",
        description:
          "Swarm plans accept empty optional model settings. Qooqi checks that a proposal can be reopened before saving it and tells the agent when a target is missing its model, so it can correct the plan.",
      },
      {
        id: "restore-desktop-menu-labels",
        title: "Restore desktop menu labels",
        description:
          "Native menu items including About, Close Window, Hide and Quit have their labels back. Translation checks now catch missing keys selected from lookup tables as well as keys used directly.",
      },
      {
        id: "compare-token-usage-on-public-profiles",
        title: "Compare token usage on public profiles",
        description:
          "See the estimated USD equivalent of lifetime tokens and individual top models at standard API input rates. The total includes models outside the top ten. Missing prices appear as dashes and incomplete totals are marked. This comparison excludes output pricing, caching and subscription terms and does not represent your bill.",
      },
      {
        id: "catch-up-after-switching-networks",
        title: "Catch up after switching networks",
        description:
          "With a compatible iPhone client, the desktop can overlap connection setup with authorization and send the latest event for each changed chat when up to 128 chats changed. Older clients keep their existing connection path. Access still requires a fresh account check.",
      },
      {
        id: "send-messages-and-follow-streaming-replies",
        title: "Send messages and follow streaming replies",
        description:
          "The desktop reads checkpoint information concurrently when sending and limits how much streaming data is in flight. If a slow client falls too far behind, it reloads current state instead of leaving an ever-growing queue on the host.",
      },
      {
        id: "recover-a-stalled-remote-tunnel",
        title: "Recover a stalled remote tunnel",
        description:
          "The host reports whether its connector is ready, so a saved route alone no longer signals that the desktop is reachable. After 16 consecutive failed probes with no active sessions, the host can restart a stalled connector.",
      },
      {
        id: "diagnose-pairing-and-reconnection-failures",
        title: "Diagnose pairing and reconnection failures",
        description:
          "Aggregate service reports distinguish rate limits, subscription checks, billing outages and partial access grants. Recovery measurements group successful remote reconnects after a tunnel error into time ranges to help identify persistent delays.",
      },
      {
        id: "find-the-right-provider-and-command",
        title: "Find the right provider and command",
        description:
          "The provider list includes Oh My Pi. The slash command guide shows /fork to branch a conversation and removes the unsupported /branch alias. The Stable guides also cover recent changes through 2.7.",
      },
    ],
  },
  "2.7.0": {
    date: "Dec 23",
    features: [
      {
        id: "plan-a-swarm-from-one-chat-beta",
        title: "Plan a swarm from one chat (Beta)",
        description:
          "Type /swarm followed by an objective in a project chat. Try asking one team to update independent API routes and another to write tests. Choose providers you already use, review the proposed teams and select Approve to start. Each worker uses your connected account’s allowance.",
      },
      {
        id: "test-a-few-tasks-before-starting-the-rest",
        title: "Test a few tasks before starting the rest",
        description:
          "A plan can contain up to 100 tasks. For more than five tasks, three run first by default. A failed trial pauses the rest. Four workers run at once by default, with a ceiling of eight across swarms on the computer. The default usage cutoff stops new assignments to an account at 80%.",
      },
      {
        id: "review-the-workers-that-need-you",
        title: "Review the workers that need you",
        description:
          "Open the swarm card to see who is waiting for input. Review takes you to the relevant chat. Stop interrupts active workers and cancels queued tasks while keeping finished work. Once the tasks settle, the original chat resumes with a summary.",
      },
      {
        id: "choose-where-workers-make-changes",
        title: "Choose where workers make changes",
        description:
          "In Git projects, each worker gets a worktree based on the chat’s checkout. If the repository has a remote, Qooqi pushes each worker branch when it names it. Outside Git, workers share the project folder. Pick independent tasks to avoid overlapping edits.",
      },
      {
        id: "use-qooqi-in-17-languages",
        title: "Use Qooqi in 17 languages",
        description:
          "Open Settings → General → Interface language to switch immediately, including native menus. System follows your device. Choose English, Italian, Spanish, Latin American Spanish, French, German, Brazilian Portuguese, Polish, Russian, Ukrainian, Turkish, Swedish, Japanese, Korean, Simplified Chinese, Traditional Chinese or Thai. Missing translations fall back to English.",
      },
      {
        id: "find-a-pdf-without-remembering-the-chat",
        title: "Find a PDF without remembering the chat",
        description:
          "Open Qooqi Design and filter by Artifacts, Images or PDFs. The library collects the latest artifact revisions and attachments from active chats. These files are available without Qooqi Pro. Opening designs still requires Qooqi Pro.",
      },
      {
        id: "bring-priority-chats-into-infinity",
        title: "Bring Priority chats into Infinity",
        description:
          "While Infinity is open, a running chat, a request for input or an unread result can appear on the active desktop without taking focus. Chats already on another desktop stay there. Close a pane to set it aside until the chat runs again or returns to Priority.",
      },
      {
        id: "read-status-at-a-glance",
        title: "Read status at a glance",
        description:
          "Blue borders show work in progress, indigo marks questions, amber marks approvals and green means a finished reply is unread. Desktop indicators help you find activity outside the current view.",
      },
      {
        id: "move-a-group-or-keep-one-column",
        title: "Move a group or keep one column",
        description:
          "Choose Tidy up → Stacked to put new chats below the previous ones. Shift-click panes or Shift-drag to select several, then drag a header to move them together. Undo reverses the whole move.",
      },
      {
        id: "introduce-two-chats",
        title: "Introduce two chats",
        description:
          "Choose Connect to… in a pane menu and pick a chat. Qooqi drafts a mention for you to edit and send. When connecting a local checkout with a worktree, start from the local chat.",
      },
      {
        id: "fold-away-long-environment-lists",
        title: "Fold away long Environment lists",
        description:
          "Collapse Threads and Pull requests independently. Both headings keep their counts visible, and the Threads heading shows status dots even when the list is closed.",
      },
      {
        id: "see-which-models-account-for-your-usage",
        title: "See which models account for your usage",
        description:
          "Public profiles list up to ten models with token share, turns and tokens. The ring counts all models used. Public pages also have canonical links and a dedicated sitemap so search engines can discover them.",
      },
      {
        id: "keep-reading-while-replies-arrive",
        title: "Keep reading while replies arrive",
        description:
          "Scrolling through long conversations is smoother while a reply streams. Images loading into the transcript cause fewer jumps, and the scrollbar and edge fades take less work to draw.",
      },
      {
        id: "navigate-a-busy-canvas",
        title: "Navigate a busy canvas",
        description:
          "Infinity reduces redraws during pans, zooms and drags. You can drag a live pane by its header again, double-click its title to rename it and see the minimap update when panes change width.",
      },
      {
        id: "keep-queued-messages-and-images-with-the-right-chat",
        title: "Keep queued messages and images with the right chat",
        description:
          "Queued messages wait for an active send to start its turn instead of disappearing unsent. Switching threads now gives the composer a separate image queue.",
      },
      {
        id: "recover-a-claude-conversation",
        title: "Recover a Claude conversation",
        description:
          "If Claude refuses full access, switch to Ask for approval and resend in the same thread. An expired login now points you back to sign-in. On Windows, Qooqi also checks the native Claude installation in your profile’s .local/bin when the desktop search path is stale.",
      },
      {
        id: "retry-antigravity-sign-in",
        title: "Retry Antigravity sign-in",
        description:
          "When the CLI is installed but signed out, retry from Accounts or the account editor. Antigravity and Oh My Pi logos stay visible in the picker, and the macOS notch shows the Antigravity icon and refreshes newly loaded icons.",
      },
      {
        id: "open-more-ssh-configurations-and-codex-histories",
        title: "Open more SSH configurations and Codex histories",
        description:
          "SSH now follows quoted Include paths containing spaces. Codex imports recognize conversation IDs even when the rollout filename uses different capitalization, including when tracing fork history.",
      },
      {
        id: "retry-after-a-failed-operation",
        title: "Retry after a failed operation",
        description:
          "Computer control can be enabled again after a failed settings write. A late update check error no longer hides Install when an update has already downloaded.",
      },
    ],
  },
  "2.6.0": {
    date: "Dec 21",
    features: [
      {
        id: "put-your-chats-on-one-canvas",
        title: "Put your chats on one canvas",
        description:
          "Open Infinity from the navigation rail, or choose Open in Infinity from a chat menu. Put a plan, an implementation and a review side by side. Each pane opens the original conversation, so you can keep working from either view.",
      },
      {
        id: "give-each-project-its-own-desktop",
        title: "Give each project its own desktop",
        description:
          "Add a desktop from the top bar and name it for a project or task. Dots show where agents are working or waiting for you. Layouts stay on this device. Closing a pane or deleting a desktop leaves the chats intact.",
      },
      {
        id: "find-the-next-chat-that-needs-you",
        title: "Find the next chat that needs you",
        description:
          "Click a marker at the edge of the canvas to jump to a waiting chat. Press Command+Option+A on Mac or Ctrl+Alt+A elsewhere to visit the next one, starting on this desktop. Press / on the canvas to search across desktops.",
      },
      {
        id: "reply-without-leaving-the-overview",
        title: "Reply without leaving the overview",
        description:
          "The floating dock names the chat that will receive your message. Send a reply there to bring that pane into view, or press Enter on the canvas to use its full composer. On an empty desktop, your first message starts a chat.",
      },
      {
        id: "follow-work-an-agent-delegates",
        title: "Follow work an agent delegates",
        description:
          "When an agent opens a child thread, it appears beneath its parent with a line connecting the two. The parent shows how many children are still working.",
      },
      {
        id: "keep-the-inspector-open-as-you-switch-chats",
        title: "Keep the inspector open as you switch chats",
        description:
          "Open a diff, file, terminal or browser beside the canvas. The inspector follows your selection and stays at normal size while you zoom. Each desktop remembers whether you left it open.",
      },
      {
        id: "move-between-the-big-picture-and-one-reply",
        title: "Move between the big picture and one reply",
        description:
          "Pinch or hold Command or Ctrl while scrolling to zoom from 10% to 200%. Shift+1 fits the whole desktop, Shift+2 fits the selected pane and Shift+0 restores actual size. Drag the minimap to travel across a large layout.",
      },
      {
        id: "read-a-conversation-in-place",
        title: "Read a conversation in place",
        description:
          "Scroll over a live pane to read it. Below 60% zoom, only the selected chat scrolls. Infinity restores your place when you return to a desktop, even if earlier messages arrive later. Scroll yourself to take control.",
      },
      {
        id: "focus-on-one-pane-at-a-time",
        title: "Focus on one pane at a time",
        description:
          "Press L for Centered mode and swipe sideways with two fingers to move between panes. Press F for full screen and Escape to return to the same view. On macOS, three-finger desktop switching depends on your trackpad settings.",
      },
      {
        id: "arrange-panes-and-undo-layout-changes",
        title: "Arrange panes and undo layout changes",
        description:
          "Drag a header to move a pane. Drag its right edge to resize all panes, or double-click the handle to reset their width. Tidy up groups panes by status or recent activity. Undo and redo apply to layout changes in the current session.",
      },
      {
        id: "keep-larger-desktops-responsive",
        title: "Keep larger desktops responsive",
        description:
          "Infinity displays up to four live chats at once. The selected pane loads first, followed by nearby chats. Other panes show previews. Zoom out further to see titles and simplified outlines.",
      },
      {
        id: "take-the-three-step-infinity-tour",
        title: "Take the three-step Infinity tour",
        description:
          "When Meet Qooqi Infinity appears after an update, choose Show me how. The tour highlights the rail button and ends with Open Infinity. New installations and phone-width windows skip the announcement. You can still open Infinity directly from the rail.",
      },
      {
        id: "choose-claude-opus-and-sonnet-5.6",
        title: "Choose Claude Opus and Sonnet 5.6",
        description:
          "New Claude chats default to the floating Opus alias, which follows the version your account reports. Opus 5.6 and Sonnet 5.6 are available in the picker with medium effort by default. You can still select 5.5 explicitly.",
      },
      {
        id: "refresh-every-enabled-claude-account",
        title: "Refresh every enabled Claude account",
        description:
          "Open Settings → Claude → Refresh models to check all enabled accounts without signing out. Qooqi can list new models between app updates. Auto permission mode still requires Claude Code to report the model for your account.",
      },
      {
        id: "keep-the-last-valid-model-list-offline",
        title: "Keep the last valid model list offline",
        description:
          "Qooqi checks its Claude catalog at startup and every six hours. If the download fails, it keeps the last valid copy. Catalog updates can add names and IDs, while existing models, aliases and defaults stay under app control.",
      },
      {
        id: "recognize-mates-across-devices",
        title: "Recognize Mates across devices",
        description:
          "The Mates button now uses the same outline as the iOS app. The navigation rail still highlights it when selected.",
      },
    ],
  },
  "2.5.0": {
    date: "Dec 21",
    features: [
      {
        id: "free-up-memory-as-you-switch-chats",
        title: "Free up memory as you switch chats",
        description:
          "Qooqi can release inactive transcripts even when a notification or a composer shortcut still needs to work. Nearby chats stay warm for ten seconds after a sidebar preview. Open chats and running work keep their own protections.",
      },
      {
        id: "close-a-diff-and-free-its-resources",
        title: "Close a diff and free its resources",
        description:
          "Closing a review pane can now stop its background diff workers. When the app goes idle, it also trims cached previews and accounts for more of the data held by each conversation.",
      },
      {
        id: "get-to-the-workspace-sooner",
        title: "Get to the workspace sooner",
        description:
          "Mini Chat, workspace search and several other panels load when you need them. Desktop also waits until first use to load browser vault tools, and the server defers its first usage snapshot.",
      },
      {
        id: "do-less-work-as-replies-stream-in",
        title: "Do less work as replies stream in",
        description:
          "Qooqi avoids copying the same conversation data as it moves from the server to the chat. The renderer also does less bookkeeping on each batch of text and each scroll.",
      },
      {
        id: "keep-large-histories-from-filling-up-memory",
        title: "Keep large histories from filling up memory",
        description:
          "The server uses smaller SQLite caches and lets the operating system manage database pages. It also trims idle memory and limits how much usage and terminal data it keeps ready for reuse.",
      },
      {
        id: "cut-background-activity",
        title: "Cut background activity",
        description:
          "Visible timestamps share a clock, hidden views skip unnecessary updates and desktop helpers wake less often. Qooqi also reclaims memory after the app moves into the background.",
      },
      {
        id: "limit-memory-spikes-during-browser-work",
        title: "Limit memory spikes during browser work",
        description:
          "Desktop bounds the data it keeps from browser automation and screenshot capture. Restoring browser sessions and opening protected storage no longer require large fixed buffers for small files.",
      },
      {
        id: "see-the-first-three-edited-files",
        title: "See the first three edited files",
        description:
          "The card below a reply keeps the first three files visible alongside the total lines added and removed. Expand the list to reveal the rest, or View changes to open the full diff.",
      },
      {
        id: "find-a-file-by-name",
        title: "Find a file by name",
        description:
          "File names stand out from their folders. Hover over a row or focus it with the keyboard to open the file in your editor or copy its path. Undo stays in the card header.",
      },
      {
        id: "recover-queued-messages-after-an-interruption",
        title: "Recover queued messages after an interruption",
        description:
          "Qooqi records when a queued message becomes active together with its start receipt. It can recover older receipts and retry work that was waiting on a failed checkpoint restore.",
      },
      {
        id: "reconnect-after-the-server-restarts",
        title: "Reconnect after the server restarts",
        description:
          "A replacement server can send a fresh snapshot even if its sequence number is lower. Late replies from an earlier replay can no longer move the chat back to a discarded position.",
      },
      {
        id: "stop-the-right-codex-turn",
        title: "Stop the right Codex turn",
        description:
          "When two starts overlap, Stop stays attached to the active Codex turn. Continuing a native Codex review also carries forward the previous turn ID.",
      },
      {
        id: "keep-desktop-actions-in-order",
        title: "Keep desktop actions in order",
        description:
          "Cancelling a waiting action leaves earlier work on the same target in place. Qooqi waits for cleanup during shutdown and stops starting queued turns as shutdown begins.",
      },
      {
        id: "keep-update-checks-from-getting-stuck",
        title: "Keep update checks from getting stuck",
        description:
          "Overlapping checks share one timeout. An error from an earlier download can no longer cancel the timeout for a newer check.",
      },
      {
        id: "handle-different-date-and-language-settings",
        title: "Handle different date and language settings",
        description:
          "Qooqi compares timestamps with different levels of precision and falls back to default formatting when a locale is invalid. Profile lookups keep their ordering separately for each user.",
      },
      {
        id: "run-one-local-mcp-server-per-connector",
        title: "Run one local MCP server per connector",
        description:
          "When several agents use the same local stdio connector, Qooqi starts one process and keeps their logical sessions separate. This helps with tools that can only open one instance. Changing the launch configuration retires the old process.",
      },
      {
        id: "recover-from-a-failed-connector-launch",
        title: "Recover from a failed connector launch",
        description:
          "If a local MCP server fails to connect, an error while closing it can no longer bring down the backend through an unhandled rejection. Qooqi keeps track of unfinished cleanup so it can try again.",
      },
      {
        id: "approve-a-headless-machine-from-the-desktop-app",
        title: "Approve a headless machine from the desktop app",
        description:
          "Sign in to Qooqi and open Settings → Connections → Devices → SSH → Enter a code. Enter the short code printed by the CLI and choose Approve before pairing. The CLI now shows these steps instead of sending you to an API page.",
      },
      {
        id: "capture-stalls-near-the-two-second-threshold",
        title: "Capture stalls near the two-second threshold",
        description:
          "The server measures event-loop delays more precisely so a pause just over two seconds is less likely to go missing from diagnostics.",
      },
      {
        id: "check-connector-support-and-reconnect-errors",
        title: "Check connector support and reconnect errors",
        description:
          "The connector guide now lists Antigravity among supported providers. The transport reference distinguishes a protocol mismatch from a server replacement so client developers can choose the right recovery step.",
      },
    ],
  },
  "2.4.2": {
    date: "Dec 18",
    features: [
      {
        id: "see-where-your-disk-space-goes",
        title: "See where your disk space goes",
        description:
          "Open Settings → Storage, formerly Worktrees. Pick a project to see its checkouts, then open a worktree to find its largest folders and linked chats. Select Other files for databases, backups, agent accounts, attachments and logs. Sizes are estimates.",
      },
      {
        id: "clean-up-one-project-at-a-time",
        title: "Clean up one project at a time",
        description:
          "Zoom into a project before choosing Free up to limit cleanup to that view. Qooqi checks Git and chat ownership again before removing a checkout. Branches and conversations stay available. Copy any ignored files you need, such as a local .env, before confirming.",
      },
      {
        id: "switch-between-the-graph-and-a-list",
        title: "Switch between the graph and a list",
        description:
          "Select a status in the legend to highlight matching worktrees. Press Escape to step back out of a group, or choose List to scan rows instead. Narrow windows switch to the list automatically. Existing Worktrees links open Storage.",
      },
      {
        id: "bring-over-longer-codex-conversations",
        title: "Bring over longer Codex conversations",
        description:
          "Qooqi can now import chats that Codex stores in pages. It follows the conversation back through earlier forks and stages the history in a private import store so you can continue the conversation in Qooqi.",
      },
      {
        id: "import-up-to-four-chats-at-once",
        title: "Import up to four chats at once",
        description:
          "Large Codex and Claude Code imports can copy four conversations in parallel. Stop after current lets copies already in progress finish and leaves the rest in the queue unstarted. Use Retry failed to revisit only the items that need attention.",
      },
      {
        id: "keep-the-sidebar-responsive-during-busy-runs",
        title: "Keep the sidebar responsive during busy runs",
        description:
          "In large workspaces, Qooqi loads controls and Git status near the visible projects. It groups bursts of background updates while keeping the open chat and requests for your input on the immediate path.",
      },
      {
        id: "browse-large-activity-and-kanban-views",
        title: "Browse large Activity and Kanban views",
        description:
          "Qooqi spends less time rendering distant rows and columns and checking Git for offscreen projects. Keyboard navigation still follows the complete Activity list, and a card stays mounted while you drag it.",
      },
      {
        id: "spend-less-time-rebuilding-the-archive",
        title: "Spend less time rebuilding the archive",
        description:
          "Settings skips work for hidden panels. The archive now builds a shared index of related chats once per update, so changing one title no longer rebuilds that index for every archived conversation.",
      },
      {
        id: "look-up-run-scripts-when-you-need-them",
        title: "Look up run scripts when you need them",
        description:
          "Open a project’s Run menu or dialog to discover scripts for that checkout. Saved commands keep priority. If a nested package appears while you type, your command keeps its original working directory.",
      },
      {
        id: "ask-an-agent-to-explain-a-flow",
        title: "Ask an agent to explain a flow",
        description:
          "Qooqi now tells agents that chat and Markdown previews can display Mermaid diagrams. Try asking for a sequence diagram of a sign-in flow. If a diagram is invalid or too large, you can still read its source.",
      },
      {
        id: "keep-alto-access-tied-to-the-right-account",
        title: "Keep Qooqi Pro access tied to the right account",
        description:
          "Switching plans in an open checkout requires the matching verified account. Complimentary Qooqi Pro access expires separately for each eligible account and stays separate from paid subscription billing.",
      },
      {
        id: "create-a-mate-on-the-selected-computer",
        title: "Create a Mate on the selected computer",
        description:
          "The + button beside Mates now names the selected SSH computer on hover and opens the editor there, even for its first Mate. Choose This computer to create locally again. Mates are in Beta and require Qooqi Pro.",
      },
      {
        id: "get-a-reply-when-a-subagent-finishes-late",
        title: "Get a reply when a subagent finishes late",
        description:
          "If a subagent reports after the parent turn ends, the report can now start a follow-up response. Results that arrive while the agent is still working stay in the current turn.",
      },
      {
        id: "recover-fork-history-across-letter-case-differences",
        title: "Recover fork history across letter-case differences",
        description:
          "Codex imports can find an earlier conversation even when the identifier in its filename uses uppercase letters and the fork refers to it in lowercase.",
      },
      {
        id: "keep-the-last-successful-git-refresh",
        title: "Keep the last successful Git refresh",
        description:
          "When two status checks overlap and the newer one fails, Qooqi can still display the successful result. A late response cannot overwrite a newer successful check.",
      },
      {
        id: "open-workspace-paths-copied-from-windows",
        title: "Open workspace paths copied from Windows",
        description:
          "Qooqi handles backslashes as separators before resolving a relative workspace path. The same project boundary checks apply on macOS and Linux.",
      },
      {
        id: "reconnect-to-the-account-service",
        title: "Reconnect to the account service",
        description:
          "Installations using the built-in account address now contact the live service. An explicitly configured account address still takes precedence.",
      },
      {
        id: "clarify-auto-mode-requirements-and-release-checks",
        title: "Clarify Auto mode requirements and release checks",
        description:
          "The runtime guide now lists the existing Auto minimums of Codex 0.124.0 and Claude Code 2.1.111. Contributor docs explain the parallel CI checks, and browser tests wait for draft recovery before retrying a send during deletion.",
      },
    ],
  },
  "2.4.1": {
    date: "Dec 16",
    features: [
      {
        id: "follow-a-run-from-the-mac-notch",
        title: "Follow a run from the Mac notch",
        description:
          "With Qooqi Pro, hover over the Notch island and right-click a chat. Related tool calls now fold together. Expand a group to see what ran, how long it took and which files changed, with additions and deletions for each file. Finished turns follow your Fold finished turns setting.",
      },
      {
        id: "inspect-a-failed-command-without-leaving-your-app",
        title: "Inspect a failed command without leaving your app",
        description:
          "Click a command in the island to read its output and exit code. Select the error text to copy it, or open a file edit to compare the diff. Long results scroll separately. For output over 8,000 characters, the preview keeps the beginning and end. In the main chat, existing Codex conversations now show saved output, exit codes and inline diffs too. Partial diffs omit line counts.",
      },
      {
        id: "prepare-long-chats-for-the-next-message",
        title: "Prepare long chats for the next message",
        description:
          "Turn on Background compaction in Settings → Chats → Conversation to reduce pauses when context fills up. It is off by default because a summary can cost tokens even if you never use it.",
      },
      {
        id: "keep-typing-while-claude-prepares-a-summary",
        title: "Keep typing while Claude prepares a summary",
        description:
          "With auto-compact enabled, Claude Code compacts a copy between turns. Send a message before it finishes and the original session continues immediately. Qooqi uses the copy only after checking the summary, the smaller context and both transcripts. Codex 0.169.0 and later handle compaction natively and respect your existing account or profile setting.",
      },
      {
        id: "explore-large-mermaid-diagrams",
        title: "Explore large Mermaid diagrams",
        description:
          "Open a diagram full screen to trace a long path. Zoom from 50% to 300%, drag to pan and click the percentage to fit the diagram again. Press Escape to return to the conversation. Copy still gives you the Mermaid source.",
      },
      {
        id: "mark-chats-as-read-from-projects",
        title: "Mark chats as read from Projects",
        description:
          "Use the double check mark in the Projects header to clear unread chats across Spaces on this computer. Chats in hubs, snoozed chats and chats on other computers keep their status.",
      },
      {
        id: "run-project-setup-from-a-paired-iphone-or-ipad",
        title: "Run project setup from a paired iPhone or iPad",
        description:
          "A compatible paired client can ask the host to run the project’s saved setup action in a new worktree. Setup continues for up to ten minutes even if the phone disconnects. Reconnecting can retrieve the result without installing dependencies twice.",
      },
      {
        id: "give-the-composer-more-room",
        title: "Give the composer more room",
        description:
          "Once a chat starts, compact views such as pop-outs, Design, the editor and Mates tasks drop the Local and branch pickers. Permissions, the model and the context indicator stay within reach. New chats still let you choose where to work.",
      },
      {
        id: "find-matches-with-fewer-file-reads",
        title: "Find matches with fewer file reads",
        description:
          "Workspace content search stops scheduling reads once it has enough matches in order. It can cancel work when a search is abandoned and uses a faster path for plain ASCII while preserving Unicode matching.",
      },
      {
        id: "count-changes-in-large-untracked-files-with-less-memory",
        title: "Count changes in large untracked files with less memory",
        description:
          "Git status reads untracked files in small chunks instead of loading each file into memory. Binary files are still detected throughout the scan. Files over 512 MiB skip line counting.",
      },
      {
        id: "load-less-code-at-startup",
        title: "Load less code at startup",
        description:
          "The Notch island now uses Qooqi’s existing icon renderer. This removes a separate rendering library from the initial web bundle while keeping provider and tool icons consistent.",
      },
      {
        id: "release-old-conversations-when-switching-chats",
        title: "Release old conversations when switching chats",
        description:
          "The chat window can now release earlier transcripts held by old callbacks. Tool output and nested activity count toward the thread cache limit, including data that arrives late. Visible chats, active work and pending decisions stay protected.",
      },
      {
        id: "reduce-background-interference-with-claude-sign-in",
        title: "Reduce background interference with Claude sign-in",
        description:
          "Health and usage checks no longer run claude auth status, and the periodic credential check is gone. This reduces the risk of interrupting a login renewal. A request that receives an authentication error during a turn can still retry once.",
      },
      {
        id: "keep-git-status-current-after-a-refresh",
        title: "Keep Git status current after a refresh",
        description:
          "A slow status check can no longer replace a newer result after a refresh. Local checks also skip remote lookups when the view does not need them.",
      },
      {
        id: "keep-diagrams-steady-as-they-load",
        title: "Keep diagrams steady as they load",
        description:
          "A placeholder holds the diagram’s place while it renders, avoiding a flash of source code. If rendering fails, the original code remains readable.",
      },
      {
        id: "read-the-speed-menu-over-a-translucent-picker",
        title: "Read the speed menu over a translucent picker",
        description:
          "Standard, Fast and Ultrafast now have a more opaque background in translucent windows so model names underneath no longer show through.",
      },
      {
        id: "keep-attachments-inside-their-folder",
        title: "Keep attachments inside their folder",
        description:
          "Qooqi rejects relative paths that climb above the attachments directory, including paths that mix forward slashes and backslashes.",
      },
    ],
  },
  "2.4.0": {
    date: "Dec 15",
    features: [
      {
        id: "start-a-chat-from-any-mac-app",
        title: "Start a chat from any Mac app",
        description:
          "Press Shift–Command–Space while Qooqi is running. Quick chat opens over your current app with your last project selected. Choose the project, model and access level, attach a file or screenshot, then press Enter. Quick chat is in Beta and free on macOS.",
      },
      {
        id: "keep-the-conversation-beside-your-work",
        title: "Keep the conversation beside your work",
        description:
          "Sending the first message expands the composer into an always-on-top mini chat. Watch the reply stream across Spaces, follow up there or open the same thread in the main window from its title bar. You can also right-click an existing chat and choose Pop Out in New Window. Mini chat is free on macOS.",
      },
      {
        id: "see-which-agents-need-you-at-the-top-of-your-mac",
        title: "See which agents need you at the top of your Mac",
        description:
          "With Qooqi Pro, hover over the Notch island to see requests for approval or input, work in progress and replies ready for review. On a display without a notch, look for a small pill at the top center.",
      },
      {
        id: "reply-from-the-notch-island",
        title: "Reply from the Notch island",
        description:
          "Right-click or Control-click a chat in the list to dock it. Read recent messages, respond to a pending approval, send a reply or stop the running turn. Choose Pop out to continue in a floating mini chat.",
      },
      {
        id: "make-the-mac-shortcuts-and-notifications-yours",
        title: "Make the Mac shortcuts and notifications yours",
        description:
          "Change or remove Quick chat in Settings → Keyboard shortcuts. If you use Shift–Command–Space for editor hints, choose another shortcut. Alto users can switch off the island under Settings → Notifications. Existing Mac installations get a one-time introduction with an option to open a mini chat.",
      },
      {
        id: "put-a-prompt-aside-without-losing-it",
        title: "Put a prompt aside without losing it",
        description:
          "Press Escape or use the shortcut again before sending. Your text is there when you reopen Quick chat. If the main window is closed, the shortcut brings Qooqi forward first.",
      },
      {
        id: "read-mermaid-diagrams-in-replies-and-markdown-files",
        title: "Read Mermaid diagrams in replies and Markdown files",
        description:
          "Ask an agent to draw a flowchart in a Mermaid code block, or preview a README that contains one. The diagram appears once the block settles. Copy gives you the editable source, and finding text in the thread reveals that source so you can search it.",
      },
      {
        id: "keep-reading-when-a-diagram-cannot-render",
        title: "Keep reading when a diagram cannot render",
        description:
          "Qooqi shows the code while a reply streams and falls back to it for invalid diagrams, blocks over 50,000 characters and flowcharts with image nodes. Diagrams load as you scroll near them and follow the current theme.",
      },
      {
        id: "comment-on-several-parts-of-an-artifact-at-once",
        title: "Comment on several parts of an Artifact at once",
        description:
          "Select a heading, a chart and its legend, then describe the change once in the composer below the preview. Click a selection again or remove its chip to leave it out. Press Enter or use the arrow to submit the set together.",
      },
      {
        id: "send-an-external-mcp-follow-up-to-an-existing-chat",
        title: "Send an External MCP follow-up to an existing chat",
        description:
          "Enable Send follow-up messages in Advanced permissions when creating an integration. The new qooqi_send_message tool starts a turn in an idle thread or queues the message behind an active turn. Existing integrations keep their permissions.",
      },
      {
        id: "retry-an-integration-message-without-posting-twice",
        title: "Retry an integration message without posting twice",
        description:
          "Reuse the same requestId for the same integration, thread and message. Match the returned messageId in qooqi_read_task to confirm delivery. Sending to a task the integration did not create also requires Read other project tasks.",
      },
      {
        id: "remember-the-starting-branch-for-each-project",
        title: "Remember the starting branch for each project",
        description:
          "Pick a branch in From once and later chats in that project reuse it. If you have never picked one or it disappears, Qooqi falls back to the branch checked out in the project folder.",
      },
      {
        id: "start-new-chat-worktrees-from-a-fresh-base",
        title: "Start new chat worktrees from a fresh base",
        description:
          "When your base is only behind its upstream, Qooqi can start from the newer remote commit without moving your local branch. If the fetch takes more than five seconds or fails, creation can continue with the last known state. Turn off Fetch before creating worktrees in Settings → Worktrees to always start locally.",
      },
      {
        id: "keep-local-commits-and-copied-changes-together",
        title: "Keep local commits and copied changes together",
        description:
          "A branch with unpublished or diverging work keeps its local starting point. Copying uncommitted changes also uses the local commit. The new fetch setting applies to chat worktrees. Automations, handoffs and agent-created threads keep their previous behavior.",
      },
      {
        id: "review-a-pull-request-beside-the-chat",
        title: "Review a pull request beside the chat",
        description:
          "The dock now matches Code review. Switch between Summary, Changes and Timeline, see added and removed line counts, check the source and target branches, and review checks, labels and conflicts. The title pencil, approval and merge actions are available in the same panel.",
      },
      {
        id: "switch-between-computers-in-mates",
        title: "Switch between computers in Mates",
        description:
          "When another computer shares Mates, choose a computer above the list. Each has its own QooMate, pinned Mates and Needs you section. An amber dot marks a computer waiting for you, and remote rows show the last activity time. Mates is in Beta with Qooqi Pro.",
      },
      {
        id: "jump-to-the-right-mate-by-keyboard",
        title: "Jump to the right Mate by keyboard",
        description:
          "Command–1 through Command–9 follow the list on screen. The command palette still finds Mates across computers. When QooMate is working alone, the sidebar explains that instead of showing an empty team.",
      },
      {
        id: "transfer-less-data-while-agents-work",
        title: "Transfer less data while agents work",
        description:
          "Qooqi sends smaller changes to connected clients, compresses supported remote streams and avoids resending unchanged browser previews. A scripted workload measured 4.68 MB versus 15.99 MB, down 70.7% across WebSocket traffic and estimated desktop messaging. The simulated iOS cases were unchanged. Actual savings depend on the workload.",
      },
      {
        id: "resume-sidebar-updates-after-a-disconnect",
        title: "Resume sidebar updates after a disconnect",
        description:
          "On reconnect, Qooqi can pick up from the last update it received. If automatic recovery runs out of retries, Retry updates requests a fresh snapshot. An incomplete replay can no longer be mistaken for a successful refresh.",
      },
      {
        id: "continue-an-approved-oh-my-pi-plan-in-the-same-turn",
        title: "Continue an approved Oh My Pi plan in the same turn",
        description:
          "Choose Approve and execute on the active OMP plan to begin implementation and return the composer to Default. Refine plan, cancellation and answers to expired requests leave Plan mode in place. A trailing newline can no longer hide the approval question.",
      },
      {
        id: "inspect-files-while-planning-with-antigravity",
        title: "Inspect files while planning with Antigravity",
        description:
          "In Plan mode, Antigravity can ask once for a file read, search or supported inspection command. Writes and general execution stay blocked. Qooqi uses native Plan when available and handles the decision to leave it in the active turn. Initial file reads retain the title required by the provider.",
      },
      {
        id: "finish-tracking-opencode-background-commands",
        title: "Finish tracking OpenCode background commands",
        description:
          "A command can finish before its row appears or while the event stream is disconnected. Qooqi keeps early exit events and checks the OpenCode V2 shell record on reconnect so completed work can clear and the idle runtime can shut down.",
      },
      {
        id: "capture-the-browser-at-the-requested-size",
        title: "Capture the browser at the requested size",
        description:
          "Restored page zoom could change the size of screenshots after resizing a tab. Captures now use the display scale and retry once if the first image is empty or rejected. The panel restores its own zoom afterward.",
      },
      {
        id: "keep-other-people-s-commits-out-of-your-diff",
        title: "Keep other people’s commits out of your diff",
        description:
          "When your local base is only behind its upstream, branch comparisons, ahead counts and generated pull request descriptions use the upstream baseline so you can see what your branch actually changed.",
      },
      {
        id: "keep-drafts-and-attachments-when-a-retry-fails",
        title: "Keep drafts and attachments when a retry fails",
        description:
          "Closing a temporary chat can take time while its terminal shuts down. Cleanup now checks for a retry before discarding the draft. If deletion fails or the result is uncertain, your local text and attachments remain available.",
      },
      {
        id: "see-why-an-automation-stopped-after-a-restart",
        title: "See why an automation stopped after a restart",
        description:
          "When repeated failures disable an automation, Qooqi saves the failed run and its stop notice together. A late result, a read or an archive action can no longer overwrite the newer failure details.",
      },
      {
        id: "prevent-a-late-steer-from-starting-another-turn",
        title: "Prevent a late steer from starting another turn",
        description:
          "Clients can name the exact running turn they intend to steer. If it has ended or another turn has taken its place, the host rejects that message before saving it. Queued follow-ups and clients that omit the target keep their existing behavior.",
      },
      {
        id: "keep-old-previews-from-replacing-a-newer-capture",
        title: "Keep old previews from replacing a newer capture",
        description:
          "A browser preview that arrives after its tab closes, the panel hides or a newer capture takes over is discarded. Returning to the panel no longer brings back the outdated image.",
      },
      {
        id: "reduce-data-returned-by-the-account-api-database",
        title: "Reduce data returned by the Account API database",
        description:
          "Automatic Inbox sync no longer reads back an entire saved recap. Repeated host and account checks request fewer fields while retaining identity and access checks. This server change rolls out independently of desktop updates.",
      },
      {
        id: "keep-the-provider-guide-and-developer-checks-current",
        title: "Keep the provider guide and developer checks current",
        description:
          "The architecture guide now lists Oh My Pi among all ten providers. Shared helpers replace repeated workarounds, and the editor shortcut test waits for Monaco to load before checking which window handles the shortcut.",
      },
    ],
  },
  "2.3.0": {
    date: "Dec 14",
    features: [
      {
        id: "approve-a-pull-request-or-edit-its-title-in-code-review",
        title: "Approve a pull request or edit its title in Code review",
        description:
          "Read the diff, approve the change or continue your review on GitHub. To rename a pull request, select the pencil beside its title. Enter or clicking away saves the edit, Escape cancels it, and a rejected edit restores the previous title.",
      },
      {
        id: "mention-a-mate-by-name",
        title: "Mention a Mate by name",
        description:
          "Type @ in Chats or Mates and choose a Mate by name and role. Select the mention later to open the right conversation, even after a rename. A mention links to the chat without sending a message, assigning work or sharing the other conversation.",
      },
      {
        id: "open-saved-artifacts-from-mates-replies",
        title: "Open saved Artifacts from Mates replies",
        description:
          "A preview now appears where the Mate placed it in the answer. If the reply leaves out the preview, Qooqi adds a card when the turn finishes. Choose Open to return to the original thread with the Artifact selected.",
      },
      {
        id: "follow-background-commands-in-opencode",
        title: "Follow background commands in OpenCode",
        description:
          "When OpenCode hands a shell command off to the background and reports its process, you can follow it in the transcript and Environment panel. The indicator follows the reported process, so a wrapper that exits early can clear the indicator before the underlying build ends.",
      },
      {
        id: "report-a-bug-from-the-sidebar",
        title: "Report a bug from the sidebar",
        description:
          "On desktop or mobile, Report a bug opens a form with space for reproduction steps. If delivery fails, your draft stays available for another attempt. General feedback stays separate.",
      },
      {
        id: "know-what-goes-into-a-bug-report",
        title: "Know what goes into a bug report",
        description:
          "Qooqi 2.3.0 Stable sends the category and details you submit. It does not automatically attach an error log, your chat history or the contents of your project. Include the steps to reproduce the issue and leave out secrets.",
      },
      {
        id: "read-comparisons-and-copy-the-underlying-data",
        title: "Read comparisons and copy the underlying data",
        description:
          "Inline visuals can lead with the main figure and show before and after values together. Wide tables turn into cards in narrow chats. Expand opens a larger view, and Copy data gives you Markdown tables to paste into a report.",
      },
      {
        id: "check-merge-readiness-at-a-glance",
        title: "Check merge readiness at a glance",
        description:
          "Switch between Summary, Changes and Timeline while keeping the line counts visible on Changes. Expand checks and labels below the title, see conflicts when they exist and identify long branch names by their endings.",
      },
      {
        id: "see-which-model-a-subagent-used",
        title: "See which model a subagent used",
        description:
          "Each compact run row shows the agent, status and elapsed time alongside the provider, full model name and available reasoning effort. You can compare runs without opening each one.",
      },
      {
        id: "get-back-to-work-sooner-on-desktop",
        title: "Get back to work sooner on desktop",
        description:
          "The window can appear while the local server starts. Qooqi loads less-used panels and Mates assets on demand. On quit, the window can close while pending provider work finishes within a bounded wait.",
      },
      {
        id: "reconnect-to-several-computers-with-less-waiting",
        title: "Reconnect to several computers with less waiting",
        description:
          "Qooqi can request access to paired hosts together and reuse recent workspace state on reconnect. A missing host need not hold up the others. Long remote threads do less work before showing their latest messages.",
      },
      {
        id: "keep-the-first-words-of-a-reply-prompt",
        title: "Keep the first words of a reply prompt",
        description:
          "Across all ten built-in providers, Qooqi passes the first text fragment through immediately and groups small follow-up fragments for up to 40 milliseconds. It flushes pending text at tool and reasoning boundaries to preserve reading order.",
      },
      {
        id: "return-to-recent-work-with-less-reloading",
        title: "Return to recent work with less reloading",
        description:
          "Qooqi keeps a bounded set of recent threads, highlighted code and Artifact previews ready for reuse. Moving the pointer over a long transcript needs fewer layout checks, and offscreen videos wait until you scroll closer.",
      },
      {
        id: "choose-what-stays-on-the-rail",
        title: "Choose what stays on the rail",
        description:
          "Spaces, Kanban, pull requests, automations and Studio start in the overflow menu on the default rail. Use Customize to bring favorites back. Secondary text and icons take a subtle cool tint that adapts to the theme in light and dark modes.",
      },
      {
        id: "reduce-background-work-between-turns",
        title: "Reduce background work between turns",
        description:
          "Inbox reuses an identity check only within one sync pass and checks again if the token changes. Routine billing refreshes avoid rewriting unchanged accounts, and idle Mates need fewer database reads.",
      },
      {
        id: "stay-signed-in-across-desktop-restarts",
        title: "Stay signed in across desktop restarts",
        description:
          "Changing local ports no longer loses the desktop session. If an account check is slow or interrupted, retry from the rail or Connections settings. Expired or revoked sessions still require sign-in.",
      },
      {
        id: "keep-rewound-replies-out-of-the-conversation",
        title: "Keep rewound replies out of the conversation",
        description:
          "Late text and completion events for removed turns can no longer bring a reply back after a rewind, including during recovery after a restart. New turns can still reuse a provider item ID.",
      },
      {
        id: "keep-claude-accounts-connected-to-the-macos-keychain",
        title: "Keep Claude accounts connected to the macOS Keychain",
        description:
          "A custom Claude home path now keeps access to the login Keychain and uses a separate account entry. Existing sessions stay under the selected .claude folder. Global CLI preferences stored in .claude.json one level above it do not carry over automatically.",
      },
      {
        id: "use-the-full-space-below-panel-headers",
        title: "Use the full space below panel headers",
        description:
          "The Artifact preview fills the dock below its title instead of shifting to the right. Inbox, Mates, the editor and maximized panels leave room for sidebar navigation and history controls.",
      },
      {
        id: "read-long-code-lines-and-recreate-a-removed-mate",
        title: "Read long code lines and recreate a removed Mate",
        description:
          "Code blocks in Mates wrap by default so long commands stay inside the message. If you remove a Mate and the same proposal comes back, you get a fresh card you can act on.",
      },
      {
        id: "respect-approval-boundaries-in-delegated-work",
        title: "Respect approval boundaries in delegated work",
        description:
          "A Mate that requires approval cannot silently take full control of a thread with broader permissions. Delegated reports can also finish without holding up other work waiting to settle.",
      },
      {
        id: "keep-composer-suggestions-tied-to-the-right-reply",
        title: "Keep composer suggestions tied to the right reply",
        description:
          "When an agent posts a later update without a new request, the composer keeps the original response paired with your question when preparing suggestions.",
      },
      {
        id: "guard-local-writes-after-a-database-rollback",
        title: "Guard local writes after a database rollback",
        description:
          "If SQLite ends a transaction unexpectedly, Qooqi blocks subsequent writes in that transaction from being saved independently. The guard covers both Node and Bun.",
      },
      {
        id: "find-the-right-shortcut-for-closing-a-thread-tab",
        title: "Find the right shortcut for closing a thread tab",
        description:
          "The keyboard reference now documents Cmd+W on macOS and Ctrl+W on Windows and Linux when the terminal is neither focused nor open as a workspace. The shortcut itself is unchanged.",
      },
    ],
  },
  "2.2.0": {
    date: "Dec 13",
    features: [
      {
        id: "build-a-website-in-chat",
        title: "Build a website in chat",
        description:
          "Ask for a self-contained HTML page, open its thumbnail in the right dock and request changes while you preview it. Anyone can save an HTML copy locally, including people using Qooqi without an account.",
      },
      {
        id: "turn-a-local-page-into",
        title: "Turn a local page into an Artifact with Qooqi Pro",
        description:
          "Choose Make public on the card or in the dock to create a private draft. Closing the confirmation leaves it private. Without Qooqi Pro, Keep local returns to your work and Upgrade to Qooqi Pro opens plan settings.",
      },
      {
        id: "point-to-the-exact-change",
        title: "Point to the exact change you want",
        description:
          "Ask a supported agent for an HTML or React JSX Artifact. Select an element in the preview and send a comment from the composer. For example, pick a chart legend and ask the agent to move it below the plot.",
      },
      {
        id: "share-one-revision-at-a",
        title: "Share one revision at a time",
        description:
          "Choose Share → Publish page to share the displayed revision. Anyone with the link can interact without signing in. Visitors cannot edit the page or see the chat. Further changes stay private until you choose Update public page, which keeps the link.",
      },
      {
        id: "control-how-long-a-link",
        title: "Control how long a link works",
        description:
          "Revoke link disables the current URL. Publishing again creates a fresh one. Revoke before deleting the chat, since deleting a chat leaves its published page online. Signed-in creators can still revoke links and export HTML after Alto expires.",
      },
      {
        id: "design-for-a-self-contained",
        title: "Design for a self-contained page",
        description:
          "Bundle the data and code your page needs. Published pages block external dependencies and network requests, and visitor changes reset on reload. Hosting pauses after the Alto renewal grace period and resumes on renewal for links you kept.",
      },
      {
        id: "work-directly-with-a-mate",
        title: "Work directly with a Mate",
        description:
          "A Mate can check the linked checkout, inspect the branch and local changes, edit files and run checks in the current chat. It can continue an existing task or delegate work that needs its own workspace. Provider permissions still apply.",
      },
      {
        id: "run-up-to-12-tasks",
        title: "Run up to 12 tasks across Mates",
        description:
          "One Mate can now run several delegated tasks at once. The shared default rises from 3 to 8. A saved value of 3 also becomes 8 on upgrade. Choose 1–12 in Settings → Mates → Parallel tasks to adjust it. Ordinary Hubs keep their limit of 8. Paired clients can read the host’s ceiling.",
      },
      {
        id: "add-context-while-a-task",
        title: "Add context while a task runs",
        description:
          "A Mate or Hub coordinator can pass a correction to a running Codex, Claude or Pi worker in the same task slot. Other engines queue the message. Retrying delivery after the turn ends no longer sends the same instruction twice.",
      },
      {
        id: "keep-cursor-working-through-follow",
        title: "Keep Cursor working through follow-ups",
        description:
          "Send another message while a Cursor Mate starts or works. Messages wait in the composer and go out in order as turns finish, so typing a follow-up no longer restarts the running turn. You can still choose Steer or Stop yourself.",
      },
      {
        id: "follow-a-task-to-completion",
        title: "Follow a task to completion",
        description:
          "See live activity in the Mate chat and get a recap tied to the completed turn. If the recap fails, the Mate can still report observed results and link the task or pull request. An unrelated reply no longer hides the update.",
      },
      {
        id: "reuse-watches-and-catch-delayed",
        title: "Reuse watches and catch delayed reminders",
        description:
          "Asking for the same active schedule again reuses it. If the chat is busy when a one-time check comes due, the check can wait up to an hour for the conversation to free up.",
      },
      {
        id: "state-a-preference-once",
        title: "State a preference once",
        description:
          "An explicit preference in English or Italian can qualify for Mate memory in a single message. Memory settings and filters for credentials and requests to forget still apply.",
      },
      {
        id: "decide-when-to-open-a",
        title: "Decide when to open a pull request",
        description:
          "Review the branch and project on the task card. Yes now opens the PR and Not now leaves it unpublished. Mates reuse existing PRs, preserve draft status and wait until the PR is ready before asking about a merge.",
      },
      {
        id: "create-a-mate-from-scratch",
        title: "Create a Mate from scratch",
        description:
          "New mate starts blank. Set the name, role, appearance, instructions, projects and engine on one screen. Choose “Use a preset” to fill untouched fields. Choose Blank to remove just the preset’s contributions. Create points out any missing fields.",
      },
      {
        id: "open-connectors-from-the-mates",
        title: "Open Connectors from the Mates sidebar",
        description:
          "The footer reads MCP connected when at least one connector is connected. Select it to manage connectors on this computer. Stop all remains in the app menu and each Mate’s menu.",
      },
      {
        id: "open-images-below-a-mate",
        title: "Open images below a Mate reply",
        description:
          "Attachments, Markdown images and local image links appear together under the message. Click a preview or press Enter to open the viewer. If a preview is unavailable, the original link remains usable.",
      },
      {
        id: "reopen-a-delegated-task-in",
        title: "Reopen a delegated task in its project",
        description:
          "Opening Qooqi on a delegated Mate thread keeps the sidebar in the right project without briefly switching to Hubs or listing the task twice. In WebKit, mascot eyes follow the curved face while idle and working, respecting reduced motion.",
      },
      {
        id: "keep-mate-conversations-in-qooqi",
        title: "Keep Mate conversations in Qooqi’s Codex history",
        description:
          "QooMate and custom Mate coordinator chats resume in Qooqi’s private Codex store. Existing chats carry context into a private thread on the next turn. Earlier Codex entries stay untouched. Ordinary chats, Hubs and delegated tasks keep their usual history.",
      },
      {
        id: "play-a-local-video-directly",
        title: "Play a local video directly in a reply",
        description:
          "Supported video links and file references in assistant replies now include a player. Playback starts when you choose it. The filename still opens the file and its menu, and hosts without streaming support offer a download.",
      },
      {
        id: "seek-through-a-render-while",
        title: "Seek through a render while work continues",
        description:
          "If a render replaces a video while you watch, Qooqi checks that each requested range belongs to the same file revision. This prevents a seek from stitching together frames from different exports, including over a remote connection.",
      },
      {
        id: "archive-finished-child-threads-together",
        title: "Archive finished child threads together",
        description:
          "With Nest agent-created threads enabled, archive a parent from the sidebar to include its finished nested work. Restore it to bring back just the threads archived with it. Drafts, pinned or snoozed threads, active work and tasks waiting for input or usage recovery stay separate.",
      },
      {
        id: "clear-activity-in-one-click",
        title: "Clear Activity in one click",
        description:
          "Use the double check mark beside the Activity filters to mark everything as read. It applies across projects even when a project filter is active. The same action remains in the menu.",
      },
      {
        id: "see-progress-on-a-slow",
        title: "See progress on a slow launch",
        description:
          "A progress indicator appears below the logo after 1.5 seconds. On macOS, Qooqi reuses memory while checking the database backup after an update. Recovery reads the affected threads first and can fall back to the full history.",
      },
      {
        id: "recover-from-a-temporary-alto",
        title: "Recover from a temporary Alto check failure",
        description:
          "Mates, Hubs and Inbox distinguish an unavailable check from a confirmed refusal. A previously verified account keeps its existing paid period and offline grace while Qooqi retries. Mates and Inbox can refresh without reconnecting the whole session or repeating your actions.",
      },
      {
        id: "track-costs-across-model-switches",
        title: "Track costs across model switches",
        description:
          "Usage now assigns reported costs to the turn and provider that produced them, reconciles Claude response blocks and estimates uncovered requests individually. Long-prompt rates apply only when request size is known. Consented daily reports group trends by provider and model, with custom names grouped under Other.",
      },
      {
        id: "resume-codex-conversations-more-reliably",
        title: "Resume Codex conversations more reliably",
        description:
          "When two sessions try to continue the same conversation, Qooqi now records ownership before making the lock visible. A second session can no longer mistake a lock still being created for an abandoned one.",
      },
      {
        id: "check-the-current-idle-provider",
        title: "Check the current idle provider defaults",
        description:
          "The provider guide now reflects the existing behavior. By default Qooqi keeps at most one idle provider process warm and stops it after 90 seconds of inactivity.",
      },
      {
        id: "reduce-background-subscription-checks",
        title: "Reduce background subscription checks",
        description:
          "Desktop refreshes now ask only for access status. Opening Settings still fetches the full plan catalog, and checkout checks remain independent. Overlapping refreshes can share a successful lookup after checking the account again.",
      },
      {
        id: "keep-live-activity-updates-in",
        title: "Keep Live Activity updates in sync",
        description:
          "The account service now reads watched turns and completion preview recipients together. Both lists reflect the same moment in time. Polling frequency and notification delivery stay the same.",
      },
      {
        id: "store-published-pages-in-a",
        title: "Store published pages in a private R2 bucket",
        description:
          "Operators can opt into private object storage without changing share links. Qooqi checks access on each view and verifies copied pages before switching storage. SQL-only deployments remain supported. Back up both stores before migrating.",
      },
      {
        id: "check-artifact-limits-in-the",
        title: "Check Artifact limits in the web build",
        description:
          "A new build check verifies that the web app reads the same Artifact size limit as the shared contracts. This catches packaging mistakes before they reach a release.",
      },
      {
        id: "read-usage-summaries-with-fewer",
        title: "Read usage summaries with fewer queries",
        description:
          "The account API can now fetch your usage summary in two database queries. The activity grid still covers 366 days, while lifetime totals include older activity. Existing databases retain their secondary index until operators verify the new queries.",
      },
    ],
  },
  "2.1.0": {
    date: "Dec 12",
    features: [
      {
        id: "stay-in-the-conversation-while",
        title: "Stay in the conversation while Mates work",
        description:
          "A Mate can send short updates before starting a task, asking a teammate or setting a watch. When its task ends, look in the same chat for the branch, pull request and checks it ran.",
      },
      {
        id: "pick-an-engine-once",
        title: "Pick an engine once",
        description:
          "Choose a provider and model from an idle Mate chat. The choice carries over to future sessions and scheduled check-ins. If saving fails, the chat tells you.",
      },
      {
        id: "follow-a-handoff-in-either",
        title: "Follow a handoff in either chat",
        description:
          "The receiving Mate gets a message with the brief and runs its own tasks. The sender shows who took the work and summarizes the outcome without repeating the other conversation.",
      },
      {
        id: "review-a-pull-request-in",
        title: "Review a pull request in chat",
        description:
          "A finished task can ask whether to merge its PR. Choose Yes, merge to approve that exact revision or Not now to dismiss the request. GitHub restrictions and any enabled merge proof still apply.",
      },
      {
        id: "watch-for-changes-and-share",
        title: "Watch for changes and share project notes",
        description:
          "Mates can watch PR checks, a branch tip or a URL and wake when the result changes. They can capture project facts from new messages and share notes across the team.",
      },
      {
        id: "know-which-mate-needs-you",
        title: "Know which Mate needs you",
        description:
          "Notifications identify the sender. A late result from a superseded turn stays quiet, and stopping work no longer produces a success recap. Working mascots glance around while keeping their heads still.",
      },
      {
        id: "start-a-hub-in-one",
        title: "Start a Hub in one step",
        description:
          "Retry an interrupted setup and open the coordinator chat directly. Activity brings decisions, workers and tasks together. Context keeps the Library, memory and linked repositories in one place.",
      },
      {
        id: "switch-hubs-without-losing-your",
        title: "Switch Hubs without losing your place",
        description:
          "Late responses no longer replace the current Hub or a newer document revision. Search the Library one page at a time. Restoring a Hub leaves chats you had already archived alone.",
      },
      {
        id: "pair-a-phone-with-a",
        title: "Pair a phone with a headless host",
        description:
          "Run qooqi remote code on a linked server to get a single-use code and a terminal QR code. The CLI waits for the device and prints approval instructions when needed. Headless Linux is in early access.",
      },
      {
        id: "manage-connectors-from-a-paired",
        title: "Manage connectors from a paired device",
        description:
          "On a compatible iPhone or iPad, add a remote connector by URL or from the catalog, reconnect it or remove it. This requires a loopback sign-in redirect. Servers without sign-in connect immediately without desktop confirmation. Stdio and proposals stay on the computer.",
      },
      {
        id: "reconnect-after-a-network-interruption",
        title: "Reconnect after a network interruption",
        description:
          "The host frees connection slots held by phones that stopped responding. Stream renewal keeps the old stream until a replacement is ready, and an abnormal disconnect can trigger a fresh connection.",
      },
      {
        id: "type-an-ssh-destination-directly",
        title: "Type an SSH destination directly",
        description:
          "Add Host accepts user@host and user@IPv4 alongside existing OpenSSH aliases. You can connect without creating an alias first.",
      },
      {
        id: "steer-without-splitting-the-conversation",
        title: "Steer without splitting the conversation",
        description:
          "Messages sent during a response stay with the live turn. Queued and steering messages appear once, including when a split pane changes width. Older saved conversations keep their original grouping.",
      },
      {
        id: "fix-a-failed-prompt-in",
        title: "Fix a failed prompt in place",
        description:
          "If a turn fails before producing output, edit and resend its original request. A completed conversation can also move to another provider while its old session restarts.",
      },
      {
        id: "see-what-a-script-actually",
        title: "See what a script actually called",
        description:
          "Code Mode shows the MCP tools invoked inside an execute step and updates them as work progresses. File chips ignore multiline tool output, and links containing several file URLs open the first target.",
      },
      {
        id: "bring-a-terminal-beside-the",
        title: "Bring a terminal beside the chat",
        description:
          "Press ⌘⌥J on macOS or Ctrl+Alt+J on Windows and Linux to open the right terminal or hide it again. Bind rightDock.toggle to reopen the last pane. Closing the final tab collapses the dock.",
      },
      {
        id: "toggle-the-sidebar-with-s",
        title: "Toggle the sidebar with ⌘S or Ctrl+S",
        description:
          "The editor still saves while its controls have focus. Windows and Linux terminals keep Ctrl+S for the shell. The model picker also closes reliably on Escape, navigation and outside clicks.",
      },
      {
        id: "more-room-around-the-conversation",
        title: "More room around the conversation",
        description:
          "Move the floating browser into the bottom corner beside the composer when space allows. The scrollbar appears on hover or scroll. Updated sidebar contrast and spacing separate work summaries from answers, and chat stays mounted as split view loads.",
      },
      {
        id: "copy-designs-and-refresh-browser",
        title: "Copy designs and refresh browser permissions",
        description:
          "Copy as PNG keeps the clipboard action tied to your click or shortcut. Refreshing browser sources clears stale consent so an earlier choice cannot carry into a different session.",
      },
      {
        id: "sign-in-to-antigravity-and",
        title: "Sign in to Antigravity and track usage",
        description:
          "Start Google sign-in from Qooqi. Account checks and agent launches use the same home. Analytics reads per-request token and model data from local conversations, including outside sessions in This Mac.",
      },
      {
        id: "restore-codex-writing-tools",
        title: "Restore Codex writing tools",
        description:
          "Titles, commit messages and other generated text work with the stricter configuration checks in Codex CLI 0.177.1. Agents can also rename their own chat.",
      },
      {
        id: "recover-a-missing-claude-transcript",
        title: "Recover a missing Claude transcript",
        description:
          "Qooqi checks for a missing local conversation before sending the next turn. Eligible Claude chats and writing helpers now identify Qooqi as their client while keeping the selected model, effort and approvals.",
      },
      {
        id: "retry-a-failed-start-and",
        title: "Retry a failed start and stop busy agents",
        description:
          "A failed provider start no longer permanently blocks the thread. OpenCode sends the main stop request alongside subagent requests on shared servers. Pi waits for its model list before deciding a model is unavailable.",
      },
      {
        id: "more-predictable-git-operations",
        title: "More predictable Git operations",
        description:
          "Pull avoids racing a separate upstream fetch. A failed Git check reports the error, and Qooqi recognizes a plain folder even when Git prints messages in another language.",
      },
      {
        id: "less-repeated-work-in-long",
        title: "Less repeated work in long chats",
        description:
          "Qooqi reuses completed transcript rows while the live response grows, limits retained detail and reuses unchanged workspace snapshots. Repairs and relevant session changes invalidate cached data.",
      },
      {
        id: "release-memory-between-bursts-of",
        title: "Release memory between bursts of work",
        description:
          "The desktop backend can return unused heap memory after activity settles. Smaller caches and less frequent idle polling reduce background work while keeping stall detection active.",
      },
      {
        id: "start-safely-after-an-update",
        title: "Start safely after an update",
        description:
          "On supported Macs, Qooqi can clone the database before migration and compress the backup later. If cloning is unsafe it uses the usual snapshot. Low disk space gets a clear explanation, and interrupted replay resumes where it stopped.",
      },
      {
        id: "quit-with-a-clear-picture",
        title: "Quit with a clear picture of active work",
        description:
          "Quit immediately when the local backend reports no active work. If new work starts before you confirm, the list refreshes. Background tasks are listed separately. Closing a Mac window keeps work running.",
      },
      {
        id: "desktop-details-across-platforms",
        title: "Desktop details across platforms",
        description:
          "macOS fullscreen gives the sidebar controls their space back. Voice recording follows the latest microphone choice. Hyprland window controls work through the compositor, and Linux terminals do less work during launch and resize.",
      },
      {
        id: "more-reliable-tool-and-session",
        title: "More reliable tool and session setup",
        description:
          "Computer Paste uses a schema compatible with stricter tool validators. Provider launches filter environment keys consistently across letter cases, and ACP session replay uses one clock to decide when loading has settled.",
      },
    ],
  },
  "1.1.0": {
    date: "Nov 2",
    features: [
      {
        id: "recovery",
        title: "Keep work moving after interruptions",
        description:
          "Ordinary running chats can continue after an unexpected server shutdown. Queued messages and subagent work recover more reliably.",
        details:
          "Recovery checks saved work before repeating operations. Approvals, unanswered questions, native subagents and managed tasks keep their own recovery rules. Claude Stop reports success only after verified runtime retirement.",
      },
      {
        id: "usage-limits",
        title: "Resume after usage limits",
        description:
          "An optional provider setting lets supported Codex and Claude tasks continue after a verified usage-limit reset.",
        details:
          "Off by default. The execution computer must be running, and the same account and model must remain available. Stop, manual sends and account changes cancel the wait; unknown or ambiguous limits stay manual.",
      },
      {
        id: "languages",
        title: "Use Qooqi in Spanish",
        description:
          "Choose English, Spanish or System in Settings → General → Language. The interface and native menus follow your preference.",
        details:
          "Your messages, provider output and code remain unchanged. An already loaded editor may need the offered reload to update its engine labels. Simplified Chinese is available in Qooqi Beta.",
      },
      {
        id: "chat-workspace",
        title: "Clearer chats and remembered panels",
        description:
          "Agent narration reads as prose, tool rows stay compact, and subagent rows show their model and effort. Each chat remembers its right-panel width.",
        details:
          "The new-chat action remains available without open tabs. Completed background work groups correctly, resumed timers stay accurate, and editor folders can be dragged into the composer.",
      },
      {
        id: "attachments",
        title: "Safer attachment recovery",
        description:
          "Failed photo preparation preserves your draft, private inline images recover safely, and desktop attachment uploads reach the correct server route.",
        details:
          "Unsupported native-review attachments are rejected without discarding work already accepted by the provider.",
      },
      {
        id: "providers-performance",
        title: "Provider fixes and lighter runtime state",
        description:
          "Pi supports current OpenAI sign-in while preserving existing SDK integrations. Cursor usage reads support safe-storage tokens. Runtime work retains less state and copies fewer computer frames.",
        details:
          "These are targeted reductions, not a whole-app memory or battery benchmark. Provider authentication and account isolation remain in force.",
      },
      {
        id: "offline-compaction",
        title: "Reclaim legacy database space offline",
        description:
          "The installed qooqi-compact-database command can compact a closed legacy database after verifying a private copy.",
        details:
          "Close every client first and supply the correct absolute database path. Scratch space is required; the command preserves retained rows and migration backups and never selects another app channel automatically.",
      },
    ],
  },
  "1.0.9": {
    date: "Oct 25",
    features: [
      {
        id: "native-editor-stable",
        title: "Native code editing in Stable",
        description:
          "Files, editable diffs and previews now share the Code OSS editing engine, with TypeScript and JavaScript intelligence, navigation, rename and debugging.",
        details:
          "Editor commands appear in Shortcuts and Keybindings. Existing save and conflict handling remain in charge; large previews keep their lightweight fallback. Debugging executes workspace code and downloads its debugger on first use.",
      },
      {
        id: "connectors-stable",
        title: "Connect your tools in Stable",
        description:
          "Settings → Connectors is now available in Stable. Sign in to supported remote MCP tools once and use them from compatible provider sessions.",
        details:
          "Provider support varies. New sessions receive connected tools; running sessions retain their original set. Stable and Beta keep separate credentials and data homes, and diagnostics remain Beta-only.",
      },
      {
        id: "stop-progress",
        title: "More reliable Stop and progress recovery",
        description:
          "Stop retries stay attached to their original runtime and turn. Command progress retains its identity across recovery, and provider errors show readable messages.",
        details:
          "A retry cannot stop a replacement runtime or a later turn. Uncertain or failed stops remain reported as such, while queued messages survive interrupt-only controls.",
      },
      {
        id: "goals-opencode",
        title: "Visible goals and isolated OpenCode sign-in",
        description:
          "A new /goal in an idle chat starts with a visible message. OpenCode sign-in and cold model discovery use private servers when the installed CLI supports them.",
        details:
          "Plan mode and existing goals retain their current behavior. Native clients can discover visible-goal startup support. Authentication terminals keep usable colors even when the server inherited a minimal terminal environment.",
      },
      {
        id: "workspace-refinements",
        title: "Project logos and clearer workspace controls",
        description:
          "Projects use detected local logos unless you chose a custom glyph. Hub workers no longer offer Snooze or Hub actions, and the landing pattern stays continuous beneath the composer.",
      },
      {
        id: "backup-platform",
        title: "Compressed recovery backups and accurate Mac requirements",
        description:
          "New pre-migration SQLite backups are compressed, with recovery support for both formats. Mac packages declare macOS 13 as their minimum and updater feeds enforce it.",
        details:
          "Backup creation still requires scratch space for the snapshot and compressed output. Existing backups remain readable. This release also updates the build toolchain to Bun 1.4.4 for security fixes.",
      },
    ],
  },
  "1.0.8": {
    date: "Oct 23",
    features: [
      {
        id: "handoff-recovery",
        title: "More dependable provider handoffs",
        description:
          "Send, Continue task and Implement use the same handoff path; queued messages follow the provider and model the chat now uses.",
        details:
          "Auto access-mode saves preserve pending switches. Background tasks still require an explicit stop before a switch can replace their runtime. Failed switches retain the source session.",
      },
      {
        id: "codex-context",
        title: "Recover Codex context and see runtime warnings",
        description:
          "A fresh session after a failed native resume receives the saved conversation context, including handoffs made before a first rollout exists.",
        details:
          "Recovery notices disclose omitted or shortened messages. Native Codex warnings appear in chat, and plugin catalog discovery stays isolated from live sessions. Retired gateway write credentials are renewed rather than reused.",
      },
      {
        id: "hubs-routing",
        title: "Hubs keep requests and follow-ups together",
        description:
          "Hub routing preserves original requests and attachments, gives delegated work stable task keys and avoids duplicate workers across retries.",
        details:
          "Coordinator and worker context have distinct roles and source labels. Ordinary follow-ups queue without interrupting; steering is reserved for immediate corrections. Non-Git workers can settle, and settings remain saveable after pausing or resuming.",
      },
      {
        id: "subagent-work",
        title: "Follow Devin background work and running agents",
        description:
          "Devin background work and subagents retain their task identity, permission ownership and state across native replay and session recovery.",
        details:
          "Running subagents appear above the composer. Orphaned agent tasks settle instead of remaining active indefinitely, and Claude child chats show the model reported by the child runtime.",
      },
      {
        id: "live-diffs",
        title: "Review complete captured changes while a turn runs",
        description:
          "Turn diffs can show the latest captured file-tool snapshot and complete Codex cumulative patches before completion.",
        details:
          "Previews use a captured baseline and exact patch revision, survive reconnects and retain Ignore whitespace. Unavailable or incomplete evidence is reported rather than reconstructed from later edits. Untracked nested repositories no longer prevent ordinary working-tree diffs.",
      },
      {
        id: "workspace-controls",
        title: "New chats and project actions stay close to your workspace",
        description:
          "The + after the chat tabs creates a new thread in the same workspace. Environment gains shared controls to create and edit project actions.",
        details:
          "Header actions are grouped, with visibility settings for Environment actions, Hand off and header actions. Cmd/Ctrl+W closes the focused chat tab or dock terminal; closing a chat tab does not stop its agent.",
      },
      {
        id: "navigation-focus",
        title: "Keep your place and keyboard focus",
        description:
          "Done and Archive choose the next chat within the active Space. Activity grouping survives remounts and reloads.",
        details:
          "New-chat creation validates the live sidebar target and preserves workspace defaults. Window activation, composer updates and terminal activation retain the control you selected. Large process tables no longer prevent idle terminal reuse; input is preserved as shell commands start.",
      },
      {
        id: "desktop-refinements",
        title: "Better Safari setup and Hyprland translucency",
        description:
          "Safari setup recognizes an existing Full Disk Access grant. Hyprland can back the translucent shell with compositor blur when blur is confirmed enabled.",
        details:
          "Other Linux sessions keep their existing window backing. Linux app artwork is installed per flavor so Stable and Beta icons stay separate. An unanswered Computer Use foreground prompt is reported as cancelled.",
      },
      {
        id: "idle-resources",
        title: "Release idle simulator and database resources safely",
        description:
          "Agent-booted simulators are released after owned work settles, while renewed and overlapping use retains its lease. SQLite reclaims deleted free pages conservatively.",
        details:
          "Simulator cleanup respects ownership. Existing databases may attempt a bounded rebuild after clean shutdown when free-space and disk-space thresholds permit; insufficient space or time defers it. Stopped Pi and Antigravity sessions recover through the normal next-turn path.",
      },
    ],
  },
  "1.0.6": {
    date: "Oct 16",
    features: [
      {
        id: "long-chats",
        title: "Less waiting in long conversations",
        description:
          "Long chats avoid repeated history scans during streaming, task updates and checkpoint work.",
        details:
          "Full conversation history remains available. The server reads only the context each operation needs and resolves outstanding requests and task snapshots in one pass.",
      },
      {
        id: "parallel-work",
        title: "Smoother parallel agent work",
        description:
          "Live streams avoid redundant replay polls, and bursts of repository and file updates share bounded refreshes.",
        details:
          "Refreshes retain a final trailing read. Requests wait in bounded queues before consuming server capacity; cancellation and uncertain-delivery recovery keep their existing safeguards. The misleading server-busy popup has been removed; real reconnect notices remain.",
      },
      {
        id: "session-recovery",
        title: "Keep live work attached to the right turn",
        description:
          "Runtime reconciliation preserves the active native turn and reaches older waiting sessions through paged scans.",
        details:
          "Provider handoffs allow their durable outcome to settle without replaying native stop or start operations. Inspect the resulting chat and workspace before assuming an interrupted action failed.",
      },
      {
        id: "provider-models",
        title: "More reliable provider model controls",
        description:
          "Claude effort, thinking and fast-mode capabilities follow metadata from your installed CLI when available.",
        details:
          "Unset effort keeps Claude Code’s own default. Partial model discovery no longer replaces or persists over the last complete catalog; fallback results are retried on demand after a short cooldown. Existing models, accounts and sessions remain yours.",
      },
      {
        id: "antigravity-usage",
        title: "Correct Antigravity quota pools",
        description:
          "Antigravity usage reads the matching OAuth client and quota summary, with a legacy fallback.",
        details: "Quota availability still depends on the provider account and endpoint response.",
      },
      {
        id: "workspace-polish",
        title: "Clearer input and dependable diffs",
        description:
          "The ASCII background stays clear of the composer, command menus stay opaque, and Git diffs respect their required path prefixes.",
        details:
          "Custom Git prefix settings no longer break patch parsing or worktree transfers. Internal Codex moderation metadata no longer appears as conversation activity; actual provider errors still appear and older activity rows are preserved.",
      },
    ],
  },
  "1.0.6-beta.1": {
    date: "Oct 15",
    features: [
      {
        id: "connectors",
        title: "Connect your tools to Qooqi Beta",
        description:
          "Sign in to remote MCP services from Settings → Connectors and use their tools in supported agent sessions.",
        details:
          "Claude, Codex and OpenCode support remote HTTP connectors; ACP providers require advertised HTTP MCP support. Pi, Devin and Antigravity do not. New sessions receive connected tools. Custom URLs require public HTTPS; sign-in requires loopback. Slack needs your own OAuth app and an updated redirect URL when the desktop port changes. Stable keeps Connectors disabled.",
      },
      {
        id: "inline-visuals",
        title: "Interactive visuals inside your conversations",
        description:
          "Agents can now show charts, tables, comparisons, checklists and calculators directly in Beta chats.",
        details:
          "Native components follow your theme and font size. Desktop apps also support isolated, self-contained HTML views; browser-hosted clients show native components only. Visuals stay with their chat in the current app’s data home.",
      },
      {
        id: "composer",
        title: "A compact composer with room for your work",
        description:
          "Short drafts fit into a single row that expands for longer messages. Goals, tasks and changes sit in floating capsules above it.",
        details:
          "Open a capsule for details or use the + menu for extras. Plans remain accessible, queued drafts survive layout changes, and narrow editor panes keep branch and model controls readable. Notices and task controls use the same compact layout.",
      },
      {
        id: "activity-priority",
        title: "Find the chats that need you next",
        description:
          "Activity’s Priority section puts approvals, questions and ready plans ahead of unseen results and running work.",
        details:
          "Rows hold their place while you work through them; Clear read refreshes the list. Use mod+alt+a to cycle through chats waiting on you and unseen work. Native subagent chats stay in their parent’s cards and roster instead of filling the sidebar.",
      },
      {
        id: "simulator",
        title: "More capable iOS simulator tools",
        description:
          "Agents can launch and inspect apps, wait for screens, read bounded logs and configure test conditions, with repaired input on Xcode 27.",
        details:
          "Actions return screen evidence and report when a screen has not settled. Tools support app restarts, launch arguments and environment, appearance, text size, location and privacy settings. Input and configuration retain approval checks; app builds still use your project’s build tools.",
      },
      {
        id: "claude-permissions",
        title: "Claude keeps the permissions and session you chose",
        description:
          "Ask for approval explicitly selects Claude’s default permission mode. Changing behavior settings such as Artifacts no longer discards a resumable session.",
        details:
          "Permission descriptions distinguish Claude’s modes from Codex’s sandbox policies. Finished or interrupted foreground Claude tasks settle with their turn, without stopping background work that still owns its lifecycle. Slash-command catalog updates no longer appear as unknown transcript events.",
      },
      {
        id: "history-performance",
        title: "Less waiting on task-heavy conversations",
        description:
          "Opening a conversation with many task updates avoids repeated quadratic database scans.",
        details:
          "The query retains the same reconstructed task state and history. Stale transcript row measurements are also ignored. These fixes address specific slow-query and layout cases; they do not establish that every server or provider stall is resolved.",
      },
      {
        id: "claude-usage",
        title: "Clearer Claude token totals",
        description:
          "Resumed Claude sessions avoid counting restored usage again, and Inbox separates observed cache reads from other tokens.",
        details:
          "Accounting keeps native-session and process identity, preserves child usage until a real parent result covers it, and excludes output from cache-read estimates. Historical records without enough evidence remain partial; these figures are not an independent billing statement.",
      },
      {
        id: "browser-focus",
        title: "Keep typing while an agent uses the browser",
        description:
          "Agent clicks, typing and browser inspection no longer take native focus from the composer.",
        details:
          "Native browser hover also preserves the keyboard target. Input uses the tab’s protocol connection, and restored screenshot visibility keeps its focus behavior. This does not promise every website accepts automated input.",
      },
      {
        id: "handoff",
        title: "Resolve a blocked provider switch",
        description:
          "If background tasks prevent a handoff, the composer offers Stop tasks and switch.",
        details:
          "The source keeps running until you choose that action. A failed handoff retains the source selection and its actual error instead of reporting success.",
      },
      {
        id: "landing-polish",
        title: "A new empty-chat background and smaller refinements",
        description:
          "Empty chats have an animated ASCII field, with an Appearance switch and a still version for reduced motion.",
        details:
          "The field stops when hidden or disabled and stays out of terminal views. Updated tool, app and connector icons, compact archive controls, clearer permission text, and corrected plan, voice-layout and transcript clearance make everyday controls easier to use.",
      },
      {
        id: "beta-history",
        title: "Full conversation reloads and safer recovery",
        description:
          "Since the previous Beta, native chats restore their full saved conversation and apply rollbacks made while disconnected.",
        details:
          "The 1.0.2 recent-history pager and private detail cache were removed; imported provider history retains its own loader. Reconnects restore subscriptions without replaying uncertain requests. Missing owners cannot trigger abandoned child commands, and eligible ordinary chats can continue after an unexpected shutdown while approvals, goals, Hubs and scheduled work retain their own recovery rules.",
      },
      {
        id: "beta-hubs",
        title: "Clearer Hub navigation and consistent permissions",
        description:
          "Hubs appears in the main rail, with coordinator rows, worker navigation and settings beside your projects.",
        details:
          "Hiding Hubs again is respected. Check-ins use the coordinator’s current access mode; new workers inherit a supported mode or fall back to Ask for approval. Verified Claude Auto capability remains tied to the model and account. Gateway and External MCP callers can select a configured provider account for new work and automations.",
      },
      {
        id: "beta-computer",
        title: "Paste files and recover Computer Use actions",
        description:
          "On macOS, agents can paste workspace images and files, preserve supported clipboard formats and recover expired foreground requests.",
        details:
          "A newer human clipboard copy is retained. Native targeting excludes unrelated or parked document trees and cursor overlays. Input listeners recover with readiness checks, state and scroll progress avoid false repetition blocks, and uncertain text delivery is not replayed automatically. App outcomes still need verification.",
      },
      {
        id: "beta-browser",
        title: "Browser tabs keep their place through ordinary switches",
        description:
          "Inactive browser tabs stay warm longer, preserving forms, scroll and page state until runtime limits require suspension.",
        details:
          "Hidden tabs can suspend earlier under pressure. Suspended pages and tabs whose desktop window was replaced reload their saved URL when reopened; unsaved state is not guaranteed indefinitely. Desktop HTTP requests also avoid the macOS Electron socket failure.",
      },
      {
        id: "beta-session",
        title: "Protect live sessions and resume Claude deliberately",
        description:
          "Active provider work is protected from stale cleanup decisions, delayed completion events and event-loop stalls.",
        details:
          "Claude’s long-idle resume review is off by default; enable it in Providers when you want the choice. Agent and automation sends are not held for that personal review. Nested Codex sessions preserve user configuration and source-account identity, startup reconciliation respects live ownership, and behavior-only Claude settings retain resume ownership.",
      },
      {
        id: "beta-navigation",
        title: "More control over chat headers and sidebar order",
        description:
          "Turn Thread tabs off for a simpler header, and disable Working and unread on top for chronological Recently active ordering.",
        details:
          "Rows stay anchored during pointer interaction; the Automations badge counts configured automations. Working for and Worked for use compact disclosures, and background completions keep an active response together. First-message naming survives replay without overwriting manual titles.",
      },
      {
        id: "beta-provider-polish",
        title: "Provider and workspace refinements since the last Beta",
        description:
          "Pi reports missing installations accurately, Grok 4.7 Build Fast offers Extra High, and access-mode changes keep idle work settled.",
        details:
          "Provider effort and availability still depend on installed runtimes and accounts. Windows executable resolution prefers spawn-safe candidates; process scans no longer block POSIX maintenance, named pipes cannot strand ordinary file workers, and the context ring, file-read icon, Hubs empty state and Skip setup keyboard focus are corrected. Shared TypeScript preparation is serialized.",
      },
    ],
  },
  "1.0.5": {
    date: "Oct 15",
    features: [
      {
        id: "inline-visuals",
        title: "Interactive visuals inside your conversations",
        description:
          "Agents can now show charts, tables, comparisons, checklists and calculators directly in Stable chats.",
        details:
          "Native components follow your theme and font size. Desktop apps also support isolated, self-contained HTML views; browser-hosted clients show native components only. Visuals stay with their chat in the current app’s data home.",
      },
      {
        id: "composer",
        title: "A compact composer with room for your work",
        description:
          "Short drafts fit into a single row that expands for longer messages. Goals, tasks and changes sit in floating capsules above it.",
        details:
          "Open a capsule for details or use the + menu for extras. Plans remain accessible, queued drafts survive layout changes, and narrow editor panes keep branch and model controls readable. Notices and task controls use the same compact layout.",
      },
      {
        id: "activity-priority",
        title: "Find the chats that need you next",
        description:
          "Activity’s Priority section puts approvals, questions and ready plans ahead of unseen results and running work.",
        details:
          "Rows hold their place while you work through them; Clear read refreshes the list. Use mod+alt+a to cycle through chats waiting on you and unseen work. Native subagent chats stay in their parent’s cards and roster instead of filling the sidebar.",
      },
      {
        id: "simulator",
        title: "More capable iOS simulator tools",
        description:
          "Agents can launch and inspect apps, wait for screens, read bounded logs and configure test conditions, with repaired input on Xcode 27.",
        details:
          "Actions return screen evidence and report when a screen has not settled. Tools support app restarts, launch arguments and environment, appearance, text size, location and privacy settings. Input and configuration retain approval checks; app builds still use your project’s build tools.",
      },
      {
        id: "claude-permissions",
        title: "Claude keeps the permissions and session you chose",
        description:
          "Ask for approval explicitly selects Claude’s default permission mode. Changing behavior settings such as Artifacts no longer discards a resumable session.",
        details:
          "Permission descriptions distinguish Claude’s modes from Codex’s sandbox policies. Finished or interrupted foreground Claude tasks settle with their turn, without stopping background work that still owns its lifecycle. Slash-command catalog updates no longer appear as unknown transcript events.",
      },
      {
        id: "history-performance",
        title: "Less waiting on task-heavy conversations",
        description:
          "Opening a conversation with many task updates avoids repeated quadratic database scans.",
        details:
          "The query retains the same reconstructed task state and history. Stale transcript row measurements are also ignored. These fixes address specific slow-query and layout cases; they do not establish that every server or provider stall is resolved.",
      },
      {
        id: "claude-usage",
        title: "Clearer Claude token totals",
        description:
          "Resumed Claude sessions avoid counting restored usage again, and Inbox separates observed cache reads from other tokens.",
        details:
          "Accounting keeps native-session and process identity, preserves child usage until a real parent result covers it, and excludes output from cache-read estimates. Historical records without enough evidence remain partial; these figures are not an independent billing statement.",
      },
      {
        id: "browser-focus",
        title: "Keep typing while an agent uses the browser",
        description:
          "Agent clicks, typing and browser inspection no longer take native focus from the composer.",
        details:
          "Native browser hover also preserves the keyboard target. Input uses the tab’s protocol connection, and restored screenshot visibility keeps its focus behavior. This does not promise every website accepts automated input.",
      },
      {
        id: "handoff",
        title: "Resolve a blocked provider switch",
        description:
          "If background tasks prevent a handoff, the composer offers Stop tasks and switch.",
        details:
          "The source keeps running until you choose that action. A failed handoff retains the source selection and its actual error instead of reporting success.",
      },
      {
        id: "landing-polish",
        title: "A new empty-chat background and smaller refinements",
        description:
          "Empty chats have an animated ASCII field, with an Appearance switch and a still version for reduced motion.",
        details:
          "The field stops when hidden or disabled and stays out of terminal views. Updated tool, app and connector icons, compact archive controls, clearer permission text, and corrected plan, voice-layout and transcript clearance make everyday controls easier to use.",
      },
    ],
  },
} satisfies Record<string, Omit<ChangelogEntry, "version">>;
