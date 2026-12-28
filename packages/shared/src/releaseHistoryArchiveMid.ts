import type { ChangelogEntry } from "./releaseHistory";

export const releaseHistoryArchiveMid = {
  "1.0.4": {
    date: "Oct 13",
    features: [
      {
        id: "computer-paste",
        title: "Paste images and files with Computer Use",
        description:
          "On macOS, agents can paste workspace images and files into native apps, alongside text.",
        details:
          "Paste preserves supported clipboard contents and reports whether they were restored, without overwriting a newer copy you made. Files must belong to the task workspace. The agent still needs an authorized target and must verify that the app actually uploaded or saved the result.",
      },
      {
        id: "long-chats",
        title: "Open long chats faster and keep your place",
        description:
          "Long conversations open and switch more quickly, with fewer jumps while you read older messages.",
        details:
          "Content-aware row heights, bounded estimates and reusable measurements reduce layout work. Startup avoids a duplicate conversation subscription, and process cleanup no longer blocks the server with synchronous process scans. Full saved history remains available; scrolling away from the bottom keeps you in control.",
      },
      {
        id: "browser-continuity",
        title: "Switch browser tabs without losing the page",
        description:
          "Inactive browser tabs stay loaded longer, preserving page state, forms and scroll position through ordinary switches.",
        details:
          "A bounded runtime budget suspends older hidden pages when needed. Suspended agent tabs and tabs whose desktop window was replaced restore their saved URL when reopened. Tab switches also avoid a frame with both pages hidden.",
      },
      {
        id: "session-recovery",
        title: "Safer recovery for interrupted work",
        description:
          "Active sessions are better protected from delayed events, server stalls and idle cleanup. Eligible chats continue after an unexpected shutdown.",
        details:
          "Recovery asks the agent to check existing work before repeating it. Pending approvals and questions, subagents, delegated tasks, goals, Hubs and scheduled work keep their own recovery paths. Late Codex completion events cannot finish a newer turn, and provider cleanup rechecks live activity before stopping a session.",
      },
      {
        id: "sidebar-order",
        title: "A steadier sidebar, with ordering you control",
        description:
          "Chat rows hold their position while you point or click, including when you open a subagent.",
        details:
          "Turn Working and unread on top off in Settings to keep Recently active order strictly chronological. The Automations badge now counts configured automations, matching the All tab, instead of unresolved runs.",
      },
      {
        id: "hub-access",
        title: "Hubs keep the access mode you chose",
        description:
          "Coordinator check-ins use the coordinator chat’s current permissions, and new workers inherit a compatible access mode.",
        details:
          "If a worker’s provider cannot use inherited Auto mode, it starts in Ask for approval. Verified Claude Auto support stays tied to the same model and account; Devin also recognizes Ask Everytime where its catalog offers it.",
      },
      {
        id: "computer-recovery",
        title: "More reliable Computer Use recovery",
        description:
          "Expired foreground requests can be requested again, stalled input listeners restart, and verified progress no longer triggers false repetition blocks.",
        details:
          "Native targeting excludes unowned or parked document trees and the driver’s cursor overlay. Text results keep uncertain delivery explicit instead of inventing a character count. Successful tool dispatch still requires a check of the app’s actual result.",
      },
      {
        id: "provider-fixes",
        title: "Clearer provider setup and effort choices",
        description:
          "Pi correctly reports an unconfigured installation, and Grok 4.7 Build Fast offers Extra High effort.",
        details:
          "Pi keeps SDK-only setups available when credentials exist, without loading native modules during health checks. Provider preparation is bounded while process retirement retains its ownership safeguards.",
      },
      {
        id: "everyday-fixes",
        title: "Small fixes throughout the workspace",
        description:
          "The context meter’s progress ring is back, file reads use a book icon, and background completions keep an active response together.",
        details:
          "Chat and worktree names remain tied to the first message during queued replay, without overwriting a manual title. Hubs has a proper empty page, Skip setup has usable spacing and keyboard focus, and opening a named pipe in the workspace no longer blocks unrelated file requests on macOS or Linux.",
      },
    ],
  },
  "1.0.3": {
    date: "Oct 11",
    features: [
      {
        id: "hubs-navigation",
        title: "Hubs is easier to find and manage",
        description:
          "Hubs now appears in the main rail by default, with coordinator rows aligned with your project sidebar.",
        details:
          "Existing settings reveal Hubs once; hiding it again from Customize is respected. Expand worker chats, pin the coordinator or open Hub settings from its row.",
      },
      {
        id: "conversation-recovery",
        title: "A simpler conversation reload",
        description:
          "Native chats restore their full projected conversation from the server, including rollbacks made while you were disconnected.",
        details:
          "The recent-history pager and private detail cache introduced in 1.0.2 have been removed. Ordinary refreshes still preserve newer streamed text, while recovery snapshots remove reverted messages. Imported provider history keeps its Load earlier messages control.",
      },
      {
        id: "provider-recovery",
        title: "Recover without replaying abandoned work",
        description:
          "Restart recovery avoids resending child-agent commands when their owning chat is missing or deleted.",
        details:
          "Unsent work is blocked, uncertain delivery remains uncertain, and unrelated chats remain usable. Claude compaction reviews with a missing owner stay held. Deleting a chat clears queued work before optional computer cleanup.",
      },
      {
        id: "mac-http",
        title: "More reliable desktop requests on macOS",
        description:
          "Desktop HTTP requests use a maintained runtime dispatcher to avoid the Electron socket crash on macOS.",
        details:
          "The desktop keeps the existing fetch API and error behavior while initializing the dispatcher before requests begin.",
      },
      {
        id: "work-labels",
        title: "Cleaner work labels in the transcript",
        description:
          "Working for and Worked for use compact text labels, with a disclosure for finished tools and narration.",
        details:
          "The labels follow your chat font size and remove model badges and completion icons. Finished work can still be expanded, and disabling finished-turn folding keeps it visible.",
      },
    ],
  },
  "1.0.2": {
    date: "Oct 11",
    features: [
      {
        id: "hubs-stable",
        title: "Hubs comes to Stable",
        description:
          "Bring a coordinator, parallel worker chats, shared instructions and a versioned Library together in one Hub.",
        details:
          "Work across linked repositories or use a Hub for research, writing and planning. New Hubs run up to three workers at once; choose one to eight in Hub settings. Excess work waits in a persistent queue. Resolve worker approvals from the coordinator chat, pause or archive the Hub, and keep delivered files in the Library. Only you can approve worker requests. Stable and Beta retain separate Hubs and data; Beta data is not copied back.",
      },
      {
        id: "subagents",
        title: "Follow subagents without losing the conversation",
        description:
          "Claude and Codex child agents now have their own conversations, with compact launch cards and a roster in Environment and the right dock.",
        details:
          "Inspect available briefs, current steps, elapsed time and result; open, message, background or stop supported runs. Nested and repeated invocations keep their own identity. Codex children with encrypted briefs show their task name instead. Background results remain visible after the parent finishes; stopped work is shown as stopped rather than completed.",
      },
      {
        id: "todos",
        title: "Ask your agent to maintain Tasks",
        description:
          "Supported agent sessions can create, list and update the to-dos in your Tasks list directly from a chat.",
        details:
          "Set notes, priority, due date and project, mark a to-do complete or reopen it. Retried creates use a request ID to avoid duplicates. These tools maintain the list; they do not dispatch the to-do to an agent. Qooqi permissions still apply.",
      },
      {
        id: "mcp-accounts",
        title: "Choose the account your integrations use",
        description:
          "Agent gateway and External MCP callers can discover and select a configured provider account when creating work.",
        details:
          "Account-specific model discovery and validation use the selected instance. Calls without an instance keep the default account, and completed tasks release their concurrency capacity after restart.",
      },
      {
        id: "thread-tabs",
        title: "Choose a simpler chat header",
        description:
          "Turn Thread tabs off in Settings to show just the current conversation title in the desktop chat header.",
        details:
          "Tabs remain on by default. When enabled, readable widths and an overflow menu keep open conversations accessible without repeating the parent title.",
      },
      {
        id: "turns",
        title: "A clearer record of each turn",
        description:
          "Turn headers and compact work groups make long conversations easier to scan, including interrupted turns and background tasks.",
        details:
          "Claude Monitor wake-ups appear as compact disclosures. Tool groups use clearer action summaries and icons, while assistant text and activity retain their chronological order. Live follow survives layout changes and thread switches; scrolling away keeps you in control.",
      },
      {
        id: "history",
        title: "Reopen long conversations faster",
        description:
          "Recent messages load first, with Load earlier messages for older history and a private local cache for quicker reopening.",
        details:
          "Search, pinned messages and message links load the pages they need. Cached approvals, questions and queued sends wait for authoritative synchronization. Paging does not truncate saved history or exports; unavailable browser storage falls back to normal loading.",
      },
      {
        id: "queue",
        title: "Stop also pauses your queued follow-ups",
        description:
          "Queued messages stay put after you stop a turn, encounter an error or hit a usage limit.",
        details:
          "Use Resume when you are ready. The pause survives reload, and an older rate-limit event does not pause an unrelated turn. Draft edits, attachments and failed sends remain recoverable instead of disappearing during thread creation or synchronization.",
      },
      {
        id: "fork-diff",
        title: "Branch from the message you chose",
        description:
          "Provider session forks now respect the selected message, and each chat remembers its own stacked or split diff layout.",
        details:
          "Choose a default Diff layout in Settings without overwriting existing chat choices. Checkpoint initialization survives restart; Undo refuses to run while another chat is editing the same workspace. Detached Git status and automatic branch publication are handled more reliably.",
      },
      {
        id: "providers",
        title: "More dependable provider sessions",
        description:
          "OpenCode v2 reconnects avoid duplicate text, Pi gets more time for its first startup, and Claude shows whether Fast mode is actually serving.",
        details:
          "Oh My Pi preserves explicit model choices and hides internal roles. Droid custom answers, Cursor prompt usage and completed OpenCode reasoning are retained. Antigravity reports quota and OAuth failures accurately and uses discovered effort levels. Claude resumes long-idle sessions without a review by default; an optional Providers setting offers summary or full-session resume. Nested Codex sessions keep their own gateway and user configuration.",
      },
      {
        id: "recovery",
        title: "Recover connections without duplicating work",
        description:
          "Socket recovery restores subscriptions while keeping uncertain sends visible and avoiding automatic request replay.",
        details:
          "Provider recovery distinguishes abandoned starts from live connecting sessions and active message streams. Settled messages, buffered text, late image results and pending interactions retain their turn ownership after reconnects, stops and restarts.",
      },
      {
        id: "polish",
        title: "Small improvements throughout the workspace",
        description:
          "Readable chat tabs, higher-contrast light terminals, a steadier context gauge and a working Create project action improve everyday use.",
        details:
          "Composer panels align with the input and keep the transcript readable on glass. Folder names stay visible in Activity, linked right-to-left text keeps its direction, and voice waveforms fill wide tracks. Hidden browser panels release stale bounds. Changing access on an idle chat no longer starts its provider or expands finished work.",
      },
    ],
  },
  "1.0.2-beta.1": {
    date: "Oct 11",
    features: [
      {
        id: "subagents",
        title: "Follow subagents without losing the conversation",
        description:
          "Claude and Codex child agents now have their own conversations, with compact launch cards and a roster in Environment and the right dock.",
        details:
          "Inspect each brief, current step, elapsed time and result; open, message, background or stop supported runs. Nested and repeated invocations keep their own identity. Background results remain visible after the parent finishes; stopped work is shown as stopped rather than completed.",
      },
      {
        id: "turns",
        title: "A clearer record of each turn",
        description:
          "Turn headers and compact work groups make long conversations easier to scan, including interrupted turns and background tasks.",
        details:
          "Claude Monitor wake-ups appear as compact disclosures. Tool groups use clearer action summaries and icons, while assistant text and activity retain their chronological order. Live follow survives layout changes and thread switches; scrolling away keeps you in control.",
      },
      {
        id: "history",
        title: "Reopen long conversations faster",
        description:
          "Recent messages load first, with Load earlier messages for older history and a private local cache for quicker reopening.",
        details:
          "Search, pinned messages and message links load the pages they need. Cached approvals, questions and queued sends wait for authoritative synchronization. Paging does not truncate saved history or exports; unavailable browser storage falls back to normal loading.",
      },
      {
        id: "queue",
        title: "Stop also pauses your queued follow-ups",
        description:
          "Queued messages stay put after you stop a turn, encounter an error or hit a usage limit.",
        details:
          "Use Resume when you are ready. The pause survives reload, and an older rate-limit event does not pause an unrelated turn. Draft edits, attachments and failed sends remain recoverable instead of disappearing during thread creation or synchronization.",
      },
      {
        id: "todos",
        title: "Ask your agent to maintain Tasks",
        description:
          "Supported agent sessions can create, list and update the to-dos in your Tasks list directly from a chat.",
        details:
          "Set notes, priority, due date and project, mark a to-do complete or reopen it. Retried creates use a request ID to avoid duplicates. These tools maintain the list; they do not dispatch the to-do to an agent. Qooqi permissions still apply.",
      },
      {
        id: "hub-approvals",
        title: "Resolve Hub worker approvals in one place",
        description:
          "In Qooqi Beta, pending worker approvals appear above the coordinator composer, with links to the worker conversation.",
        details:
          "Approve once, allow the session when supported, decline or cancel the worker turn. Answering in either conversation clears the request in both. Only you can approve; the coordinator has no approval tool. Queued Hub tasks inherit the coordinator access mode unless explicitly overridden.",
      },
      {
        id: "fork-diff",
        title: "Branch from the message you chose",
        description:
          "Provider session forks now respect the selected message, and each chat remembers its own stacked or split diff layout.",
        details:
          "Choose a default Diff layout in Settings without overwriting existing chat choices. Checkpoint initialization survives restart; Undo refuses to run while another chat is editing the same workspace. Detached Git status and automatic branch publication are handled more reliably.",
      },
      {
        id: "providers",
        title: "More dependable provider sessions",
        description:
          "OpenCode v2 reconnects avoid duplicate text, Pi gets more time for its first startup, and Claude shows whether Fast mode is actually serving.",
        details:
          "Oh My Pi preserves explicit model choices and hides internal roles. Droid custom answers, Cursor prompt usage and completed OpenCode reasoning are retained. Antigravity preserves quota and OAuth failures, bounds helper cleanup and chooses effort only from discovered capabilities.",
      },
      {
        id: "polish",
        title: "Small improvements throughout the workspace",
        description:
          "Readable chat tabs, higher-contrast light terminals, a steadier context gauge and a working Create project action improve everyday use.",
        details:
          "Composer panels no longer cover the transcript on glass. Linked right-to-left text keeps its direction, the voice waveform fills wide tracks, and hidden browser panels release stale bounds. Beta data import preserves this installation’s runtime identity.",
      },
    ],
  },
  "0.9.1": {
    date: "Sep 22",
    features: [
      {
        id: "claude-opus-5-5",
        title: "Claude Opus 5.5",
        description:
          "Select Claude Opus 5.5 with the right model name and effort controls; the Opus alias now resolves to 5.5.",
        details:
          "The Claude Code runtime and your account determine availability. Existing explicit model choices remain unchanged.",
      },
      {
        id: "gpt-6-sol-luna",
        title: "GPT-6 Sol & Luna",
        description: "Choose GPT-6 Sol or Luna in Codex with model-specific reasoning options.",
        details:
          "Sol offers Low through Ultra effort; Luna offers Low through Max. GPT-6 Astra remains the default for chat, and GPT-6 Luna is the default for Git writing. Your installed Codex runtime and account determine which models are available.",
      },
      {
        id: "environment-tasks",
        title: "Find tasks created from an environment",
        description:
          "The Environment panel now shows tasks created from it, with direct navigation and clearer status.",
      },
      {
        id: "computer-control",
        title: "Clearer Computer control",
        description:
          "Computer previews and settings better explain which window is targeted and when control is available.",
      },
      {
        id: "opencode-recovery",
        title: "More reliable OpenCode startup",
        description:
          "Qooqi finds OpenCode across common installation paths and explains when a CLI lacks the managed-session tools it needs.",
      },
      {
        id: "release-performance",
        title: "Less repeated work",
        description:
          "Streaming, sidebar, Git, simulator and provider paths avoid redundant reads or rendering; release builds reuse verified artifacts where possible.",
        details: "These are targeted optimizations, not a universal speed or battery-life claim.",
      },
      {
        id: "small-fixes",
        title: "Polish across longer sessions",
        description:
          "Long durations include days, model favorites behave more predictably, and deleting active tasks handles cleanup more safely.",
      },
    ],
  },
  "0.9.0": {
    date: "Sep 21",
    features: [
      {
        id: "computer-beta",
        title: "Computer Use beta — macOS first",
        description:
          "Ask Qooqi to work with Mac apps and browsers. Computer Use is in beta and available on macOS only for this release; Linux is coming soon.",
        details:
          "Use /computer-use followed by a task, or opt in to Computer control in Settings. Guided Accessibility, Input Monitoring and Screen Recording setup, task approvals, background-first actions, human-readable activity and a window-specific preview keep the work visible. Stop ends the task; physical Escape interrupts the current action when Input Monitoring is granted. Closing the preview only hides it. App compatibility varies during beta.",
      },
      {
        id: "computer-preview",
        title: "Follow the app your agent is using",
        description:
          "A compact, draggable preview follows the targeted window or browser tab, with an expand control and clearer action cards.",
        details:
          "The preview retains its last frame through short gaps and uses bounded stills when a live stream is unavailable. It does not fall back to capturing the whole desktop. Preview frames are local feedback; they are not automatically streamed into model context.",
      },
      {
        id: "project-import",
        title: "Bring your Codex and Claude Code projects",
        description:
          "Discover local projects and import their conversations into Qooqi with a source picker, search, selection and progress.",
        details:
          "Choose which projects and sessions to bring over, include archived conversations when needed, and select a replacement folder for moved projects. Imports preserve source history, retain completed legacy turns and resume from separate provider session copies. Failed items can be retried without duplicating completed imports.",
      },
      {
        id: "model-presets",
        title: "Favorite a model and its effort together",
        description:
          "The tabbed model picker saves starred model-and-effort combinations for quick reuse.",
        details:
          "Refreshed Codex discovery keeps current provider model metadata in sync. Favorites preserve the selected effort, unsupported options are normalized, and the picker stays stable while adjusting reasoning effort.",
      },
      {
        id: "claude-cache",
        title: "See and review Claude prompt-cache usage",
        description:
          "Inspect observed cache reads and writes, and review expensive context resumptions before sending.",
        details:
          "Cache evidence persists across reconnects. When a resume needs review, continue with full context, compact then send, or cancel. Native compaction holds the original message until it finishes and shows progress. Cache observations and lifetime estimates are not a guarantee of a future cache hit or provider billing.",
      },
      {
        id: "claude-context",
        title: "Clearer Claude context budgets",
        description:
          "Context-budget changes are applied safely, and the interface shows the runtime budget actually in use.",
        details:
          "Local transcript diagnostics also report cache usage. Model and context changes no longer silently present stale runtime limits as the active budget.",
      },
      {
        id: "claude-artifacts",
        title: "Opt in to Claude Artifacts",
        description: "Enable Claude Artifacts, /design and /slides from Claude provider settings.",
        details:
          "Artifacts are off by default in Qooqi sessions. After enabling them, start a new session; availability depends on the installed Claude version and account. Unavailable commands now explain the requirement instead of silently failing.",
      },
      {
        id: "codex-questions",
        title: "Answer Codex questions without blocking the task",
        description:
          "Non-blocking question cards let supported Codex sessions keep working while you prepare a reply.",
        details:
          "Question state and responses are reconciled across updates. Blocking multiple-choice questions can also be cancelled when you do not want to answer.",
      },
      {
        id: "codex-resets",
        title: "Use your banked Codex resets",
        description:
          "View available reset credits and redeem one from usage panels after explicit confirmation.",
        details:
          "Qooqi rechecks the account and current limits before spending a credit. A reset is available when the five-hour or weekly limit has 10% or less remaining. Retrying an uncertain result checks the same attempt rather than spending another credit.",
      },
      {
        id: "chat-drag",
        title: "Drag chats into context or a split pane",
        description:
          "Drop a chat into the composer to mention it, or into the workspace to open a split view.",
        details:
          "Activity ordering follows your latest message rather than background assistant updates, making it easier to return to the conversations you actually touched.",
      },
      {
        id: "pull-request-actions",
        title: "More useful pull request controls",
        description:
          "PR status controls expose relevant actions, pending feedback and richer chat hover cards.",
        details:
          "Pull request lookups are cached and sidebar badges poll less often. Commit authors remain visible even without a linked GitHub account, and redundant settled status rows are removed.",
      },
      {
        id: "gateway-results",
        title: "Delegated task results come back automatically",
        description:
          "Eligible tasks created through Agent Gateway can return their completed result to the originating task.",
        details:
          "Durable delivery waits for the child output to settle and ties the result to the initial delegated run. This is a scoped completion handoff, not a promise that every long-running goal automatically reports back.",
      },
      {
        id: "transcript-polish",
        title: "A quieter, clearer live transcript",
        description:
          "Ongoing tool work uses one compact accordion line with the latest human-readable status.",
        details:
          "GitHub-style note, tip, important, warning and caution alerts render in chat Markdown. More controls follow your chosen UI text size, and temporary-chat accents stay visible on hover.",
      },
      {
        id: "editor-streaming",
        title: "Smoother editing and streaming",
        description:
          "Inserted editor lines redraw correctly, Markdown files open in Preview, and streamed text avoids stalled reveal frames.",
        details:
          "Editing performs less repeated work. Hidden presentations stop unnecessary animation ticks, and development loading skips React Compiler overhead. These changes do not establish a universal battery-life or whole-app performance percentage.",
      },
      {
        id: "macos-refresh",
        title: "A refreshed Mac app and installer",
        description:
          "New Liquid Glass app icons and a redesigned drag-to-Applications installer give Qooqi a more native finish.",
        details:
          "Alternate app icon choices persist after quitting and are reapplied on launch. Default restores the bundled system-appearance behavior. The command palette and recent-view switcher also share a cleaner visual layout.",
      },
      {
        id: "provider-reliability",
        title: "More reliable sessions and provider setup",
        description:
          "Recover Stop during stuck provider startup, preserve side-chat permissions, and avoid reloading Codex history on resume.",
        details:
          "OpenCode supports current server/model metadata; mixed Codex MCP transports are repaired. Provider settings show setup health, usage profiles include providers without token telemetry, Linux zoom shortcuts reach the main process, and browser leases use the current BetterWright lifecycle.",
      },
      {
        id: "leaner-package",
        title: "Leaner desktop packaging and release checks",
        description:
          "Unused production assets are removed while required runtime resources and third-party licenses stay bundled.",
        details:
          "Release infrastructure pins the native Computer driver toolchain and validates its provenance. Canary can bootstrap its own Rust toolchain. Cross-platform process cleanup, migration checks and native packaging remain explicit verification gates.",
      },
    ],
  },
  "0.8.4": {
    date: "Sep 14",
    features: [
      {
        id: "status-cpu",
        title: "Lower CPU use while tasks are working",
        description: "Status animations share their timing, reducing repeated interface work.",
        details:
          "In three paired local Electron status-fixture samples, median total CPU time fell from 1.489 to 0.956 seconds (35.8%), GPU-process CPU from 0.894 to 0.487 seconds (45.5%), and renderer CPU from 0.577 to 0.448 seconds (22.2%) per eight-second sample. This isolated two-animation test uses the real stylesheet and macOS vibrancy; it measures CPU work in the graphics helper, not hardware GPU utilization, battery life or whole-app savings. Reduced Motion remains supported.",
      },
      {
        id: "history-memory",
        title: "Less temporary RAM for large histories",
        description:
          "History queries select the visible records before loading large message and tool bodies.",
        details:
          "In a synthetic history with 6,000 messages and 6,000 tool activities of 16 KiB each, bulk-message query-worker peak RSS fell from 565.61 to 377.48 MiB (33.3%) and bulk-activity peak RSS from 255.92 to 115.16 MiB (55.0%). Median query time fell from 43.66 to 20.44 ms and 19.15 to 7.21 ms respectively. These are three-sample query-worker measurements, including warmup, with matching returned content; they are not total Qooqi RAM figures.",
      },
      {
        id: "provider-memory",
        title: "Stop retaining duplicate provider output",
        description:
          "OpenCode and Pi keep less obsolete tool state, and provider cleanup retains ownership until teardown completes.",
        details:
          "In a forced-GC OpenCode comparison-key fixture with 200 outputs totaling 50 MiB, retained keys fell from 50.13 to 0.14 MiB, removing 49.99 MiB of duplicate heap; parts plus keys fell from 100.19 to 50.20 MiB. Hash creation took 24.65 ms versus 8.18 ms, trading CPU for lower retention. A separate cumulative-update fixture fell from 32.50 to 0.59 MiB. These independent fixtures cannot be added together or treated as whole-app RAM. Closed host terminals and callback buffers are also disposed more reliably.",
      },
      {
        id: "streaming-storage",
        title: "Much less rewriting during long answers",
        description:
          "Streamed text is appended in chunks and assembled at completion instead of rewriting the growing answer for every delta.",
        details:
          "For a 200 KB answer delivered in 40-byte chunks, a paired production-engine fixture reduced SQLite WAL growth from 1,346.27 to 402.48 MiB (70.1%) and median streaming time from 2,651.2 to 1,738.1 ms (34.4%). A separate follow-up reduced engine WAL from about 402 to 316.4 MiB by cutting the fixed write cost. Completion rose from 3.26 to 11.97 ms as text is assembled once. WAL volume in these controlled tests is not physical SSD writes or an everyday disk-saving percentage; history, replay and completion remain durable. Release validation also fixed embedded NUL characters truncating completed text when read through Node 24 SQLite.",
      },
      {
        id: "chat-opening",
        title: "Faster warm chat opening",
        description:
          "Shared storage-schema machinery avoids repeated setup while every read still validates current saved data.",
        details:
          "In six local Chromium development-harness samples per variant and fixture, median warm route opening fell from 570.5 to 374.5 ms (34.4%) for a short chat and from 595.3 to 326.3 ms (45.2%) for the large fixture. RPC was mocked and modules were warm. These timings measure the storage-cache change inside the refactored route, not packaged startup or model response speed. Workflow timers also update their own card without rerendering the parent transcript.",
      },
      {
        id: "responsive-runtime",
        title: "Keep commands responsive under heavy history and slow consumers",
        description:
          "Background event consumers and optional provider discovery no longer hold up the command queue.",
        details:
          "Live event delivery is bounded, with durable replay restoring missed sequences in order. Latest-turn queries fetch one indexed result per chat instead of loading every historical turn. A retained synthetic query result with 600 chats and 300,000 turns records 253.79 to 21.03 ms median and 300,000 to 600 returned rows; its hardware and repetition details were not retained, so this is limited operation-level evidence. Optional OpenCode model inventory and MCP discovery have bounded cancellation and timeouts.",
      },
      {
        id: "browser-sessions",
        title: "Browser automation with saved sessions and embedded popups",
        description:
          "The embedded browser now uses BetterWright and keeps sign-in popups inside Qooqi.",
        details:
          "Import eligible login cookies for the current site, or choose All sites in this profile with explicit consent. Restore protected imported sessions across restarts where secure storage is available. Saved Logins adds save/update prompts, optional autosave, account deletion, lock/unlock and master-password-protected reveal. Optional agent access discovers account metadata only; agent password filling and generation are unavailable. Browser cookies and sign-ins are shared across tasks. Browser input, redirects, cancellation, hidden captures, Retina scaling, uploads, focus restoration and stale-session recovery have also been improved.",
      },
      {
        id: "browser-previews",
        title: "Expand browser previews and improve Safari setup",
        description:
          "Floating previews open into the interactive browser, with clearer Safari access onboarding.",
        details:
          "Collapsed browser previews remain noninteractive while agents can continue operating their target. Safari setup explains Full Disk Access and uses a refreshed app-icon and Finder flow, preserves earlier choices, and can be reopened. Browser targets survive panel mounting and recover stale connections after confirmed teardown.",
      },
      {
        id: "onboarding",
        title: "A guided first run",
        description:
          "Set up providers, sign in, choose an appearance and add your first project in one flow.",
        details:
          "The interactive setup includes provider discovery and enablement, a sign-in terminal, theme selection and a feature tour. Drop a project folder into setup or choose one manually. Replay onboarding from Settings; existing installations retain completion when their last project is removed or defaults are restored.",
      },
      {
        id: "workspace-editor",
        title: "Edit workspace files directly in Qooqi",
        description:
          "Edit from Explorer, full-file previews and supported working-tree diffs, with a lightweight large-file fallback in Explorer.",
        details:
          "The editor follows your app theme and fonts and adds undo, redo, undoable revert-all and immediate Save controls. Explorer uses highlighting up to 1,000 lines and 250,000 characters; larger files use plain editing, with line numbers up to 20,000 lines. The full file and diff editors continue to use Pierre. Unsupported, truncated and unsafe file formats stay read-only. Cmd/Ctrl+S can be configured through the existing keybinding system.",
      },
      {
        id: "editor-autosave",
        title: "Autosave with clear conflict recovery",
        description:
          "Edits save after a 400 ms typing pause, and navigation or sending a prompt waits for pending writes.",
        details:
          "One shared draft and serialized writer coordinate Explorer, file and diff editors. Saves preserve original encoding and line endings and refresh Unstaged changes without staging. Failed or conflicting saves retain the draft in the current app session, stop automatic retries and expose explicit reload/discard or full-editor Overwrite recovery. These retained drafts are not crash-recovery backups; new typing during reload is protected.",
      },
      {
        id: "diff-workflow",
        title: "Compare refs, inspect blame and navigate changes",
        description:
          "Review gains branch or commit comparisons, line blame, word-level highlighting and direct editing of supported working files.",
        details:
          "Compare scopes are remembered per repository. Next/previous navigation, scrollbar markers and Alt+Up/Down move through changed files while the file tree follows the visible file. Blame uses the displayed base and old rename paths where needed. Binary, rename, symlink, submodule, empty-repository and SHA-256 repository cases receive more accurate handling.",
      },
      {
        id: "live-and-large-diffs",
        title: "Keep Git views fresh and large reviews usable",
        description:
          "Editor saves, watched file changes and Git operations refresh mounted diffs and file gutters.",
        details:
          "Working-tree patches over the size budget now return a clearly marked partial diff rather than failing the entire review. Truncation preserves UTF-8 boundaries and shares the budget across tracked and untracked content; AI summaries are blocked for incomplete input. Branch movement and ref comparisons refresh their displayed base instead of showing stale results.",
      },
      {
        id: "selection-chat",
        title: "Turn selected text into the next conversation",
        description: "Select assistant text to Add to Chat, Add to Side or Add to new Chat.",
        details:
          "A compact shared mini composer creates a new task with the selected context. Failed queued sends remain recoverable with bounded retries. Selection controls follow your font settings and action labels no longer clip. Side chats can choose provider and model before their first real turn, including chats with imported fork history.",
      },
      {
        id: "effort-and-extras",
        title: "A clearer composer with an effort slider",
        description:
          "Adjust supported reasoning levels with a magnetic stepped slider and keep it open after choosing a model.",
        details:
          "The slider includes supported Fast and reset controls, corrected minimum fill and drag feedback; a composer setting controls the layout. The redesigned + panel groups attachments, AppSnap, Goal, Plan, Debug and supported Fast actions. Goal insertion preserves your literal text, and Fast reset and selected skill input no longer leave stale or duplicate values.",
      },
      {
        id: "appsnap-picker",
        title: "Choose the application window to attach",
        description:
          "On macOS, AppSnap offers a window picker with app icons, titles and capture readiness.",
        details:
          "The composer can capture the frontmost document window in one click; its trailing arrow or ArrowRight opens the window list. It prefers titled documents over auxiliary windows and validates the capture target with bounded retries. Window capture still depends on the relevant macOS permissions.",
      },
      {
        id: "pr-context",
        title: "Bring pull requests into the conversation",
        description:
          "Add expandable PR context cards from Repair or Add to Chat and open task PRs in the right dock.",
        details:
          "PR context survives drafts, queues, sends and retries. Modifier-click still opens GitHub. Merge controls wait for capabilities and details and recheck them at confirmation. Environment status updates immediately after actions, ignores stale fetches, and keeps merged or closed PR status visible.",
      },
      {
        id: "project-preferences",
        title: "Remember how each project starts new chats",
        description:
          "Each project remembers Local or Worktree, with clearer names and more consistent pickers.",
        details:
          "Configured project names remain readable in narrow sidebar rows. Project, branch and environment menus share compact sizing and app typography, the environment selector is labeled Work in, and sidebar PR badges use square icon controls with accessible PR numbers.",
      },
      {
        id: "documents-wikilinks",
        title: "Maximize documents and follow workspace Wiki links",
        description:
          "Expand file and document previews across the chat area and restore their split layout.",
        details:
          "Closing the final maximized pane returns to chat. Markdown supports basic workspace-root Wiki links such as [[notes/design]], [[notes/design|Design notes]] and [[guide.pdf]]. Ordinary Markdown links remain relative to the document. Embeds, heading links and block references are not added by this change.",
      },
      {
        id: "codex-recovery",
        title: "More reliable Codex startup, steering and Markdown",
        description:
          "Retry confirmed startup failures and keep tool calls and Markdown intact across text segments and steering.",
        details:
          "Codex uses one actual SQLite home instead of database/WAL symlinks through the overlay, preserving explicit overrides and regular files. Confirmed teardown permits a startup retry; uncertain process state remains protected. Effective turn boundaries persist across reloads, adjacent Markdown is kept together, and first-task startup no longer flickers.",
      },
      {
        id: "claude-usage",
        title: "Correct Claude token totals and recover pending questions",
        description:
          "Repeated SDK content blocks no longer count the same response tokens multiple times.",
        details:
          "Context usage, processed totals, cache usage and subagent totals now retain their distinct scopes. Profile Stats uses versioned, verified accounting and explains incomplete older data instead of inventing totals. Pending questions recover after restarts and expired sessions, duplicate submissions reconcile, and overage telemetry maps to the Fable weekly sublimit. Native fork resumes avoid redundant transcript recaps where supported.",
      },
      {
        id: "pi-cursor-antigravity",
        title: "Better follow-ups, background work and provider status",
        description:
          "Pi queues mid-turn messages, Cursor Task calls appear as active subagents, and Antigravity background commands survive its Stop hook.",
        details:
          "Pi retryable errors become inline warnings without losing the active turn or autonomous goal; End task cancels backoff, prompt/stop races settle, and extension status stays out of tool rows. Cursor quiet subagents remain Working. Antigravity preserves final print output, terminal results and command lifecycle while reconciling delayed and duplicate hooks. OpenCode normalizes equivalent workspace/server identities to avoid duplicate warm servers.",
      },
      {
        id: "models-automations",
        title: "Updated model names and exact automation targets",
        description:
          "GPT-6 Astra becomes the Codex default, and agent-authored automations can select an exact provider and model.",
        details:
          "Astra supports Low, Medium, High, Extra High, Max and Ultra effort with Medium as its default. Model display names are consistent without rewriting executable IDs. Standalone and dedicated automations validate explicit provider/model/options against the target workspace, can be created disabled, expose the chosen model, and preserve omitted settings on update.",
      },
      {
        id: "transcript-order",
        title: "A steadier transcript while work is in progress",
        description:
          "Message arrival and layout changes have separate scroll signals, and late activity keeps its chronological place.",
        details:
          "Tool-only activity no longer prolongs message-follow holds. Context compaction has a progress row and icon, and session restart/context-loss markers explain recovery in plain language. Duplicate approval responses and journal acknowledgement retries reconcile without stale handlers or duplicated buffered output. Completion text survives missing projected detail.",
      },
      {
        id: "simulator-images-math",
        title: "Fix simulator previews, images, math and workspace links",
        description:
          "The simulator no longer stays Connecting after its first frame, and chat screenshots recover their previews and downloads.",
        details:
          "Authenticated per-file grants renew when needed without background polling. Inspected input images stay separate from generated outputs. Bracketed display math, numeric inline formulas and literal dollar signs before links render correctly. Windows workspace directory links open through Explorer, and malformed theme share strings show a readable validation error.",
      },
      {
        id: "desktop-lifetime",
        title: "Stop the backend when its desktop owner exits",
        description:
          "The backend observes its owning Electron process and runs normal cleanup when that parent disappears.",
        details:
          "A bounded watchdog terminates a backend whose finalizer hangs, while command-line stdin behavior is preserved. Provider startup failures retain cleanup ownership, failed idle teardown can retry, and deleted host/dock terminals dispose their runtimes. These changes are covered by source and subprocess tests; release packaging is verified separately.",
      },
      {
        id: "visual-polish",
        title: "More consistent menus, glass and message surfaces",
        description:
          "Refined sidebar translucency, selected rows, message corners and softer surface borders in both themes.",
        details:
          "Final message spacing is more compact, notification surfaces are more consistent, toast actions use font-matched ghost buttons, and native macOS context-menu icons have the correct size. Picker controls use your configured typography, selection labels fit, and the sidebar trigger uses the shared PanelLeft icon.",
      },
      {
        id: "transcript-marker-removal",
        title: "Saved transcript highlights and underlines are removed",
        description:
          "The old marker controls and their stored annotation payloads are removed in this update.",
        details:
          "The migration preserves event identity, ordering and replay continuity while deleting saved highlight/underline data. Message history, pins and notes are preserved. Text selection now focuses on sending useful context into a chat or side chat.",
      },
      {
        id: "build-and-maintenance",
        title: "More focused CI work and a smaller ChatView module",
        description:
          "Server and browser tests are partitioned around their slowest work, while ChatView responsibilities move into focused modules.",
        details:
          "The local ChatView test critical path fell from 214.01 to 161.30 seconds (24.6%) and workflow jobs fell from 17 to 16; a whole hosted-CI speedup remains unverified. Windows reinstalls node_modules from the Bun cache for reliable dependency resolution. ChatView shrank from 12,932 to 5,868 lines, which is a maintainability result. Typecheck documentation now clarifies prior benchmark methodology; those earlier compiler gains are not new in 0.8.4.",
      },
    ],
  },
  "0.8.3": {
    date: "Sep 6",
    features: [
      {
        id: "packaged-provider-fix",
        title: "Fix provider startup after the 0.8.2 update",
        description:
          "The desktop app now includes the missing dependency that could prevent ACP providers from starting.",
        details:
          "Fixes the Cannot find package 'zod' error in the packaged app. Release verification now loads provider SDKs and other lazy runtime dependencies from the packaged application before publication.",
      },
      {
        id: "remember-diff-layout",
        title: "Remember your preferred diff layout",
        description:
          "Your Split or Stacked diff choice stays selected when you close and reopen the panel.",
        details:
          "The diff layout is saved locally and restored across panel remounts and app restarts. Split remains the default when no preference has been saved.",
      },
    ],
  },
  "0.8.2": {
    date: "Sep 6",
    features: [
      {
        id: "concurrent-streaming",
        title: "Smoother conversations while other tasks run",
        description:
          "Streaming code blocks keep their state, and background conversations trigger less rendering work.",
        details:
          "In the checked-in production component benchmark with five concurrent streams and one visible code message, total Chromium CPU time fell from 3.597 to 2.858 seconds (20.5%), renderer CPU from 3.196 to 2.187 seconds (31.6%), and frame-interval p95 from 25.0 to 9.6 ms. With ten streams, renderer CPU fell 20.7% and frame-interval p95 reached 9.7 ms. Unchanged code blocks remounted zero times instead of 60; the closed automation hook rendered zero times instead of 120. These short synthetic component samples exclude the complete Electron app and real providers.",
      },
      {
        id: "faster-diffs-and-tool-output",
        title: "Less waiting for large diffs and tool output",
        description:
          "Natural file sorting, read summaries, and tool-output parsing do less repeated work.",
        details:
          "Isolated production-function benchmarks reduced sorting 2,048 file paths from 36.45 to 2.59 ms (92.9%) and tree construction from 18.89 to 1.91 ms (89.9%). A normal 24 KB multiline work log improved 38%; a deliberately adverse whitespace-heavy case dropped from 2,287 ms to 0.053 ms. Counting a 2,000-line read summary improved 57.9%. Ordering, raw content, indentation, and exit codes are preserved. These are operation timings, not whole-app speedup percentages.",
      },
      {
        id: "diagnostics-and-turn-start",
        title: "Cheaper diagnostics and conversation preparation",
        description:
          "Large browser-log reads and selecting previous messages avoid repeated serialization and text normalization.",
        details:
          "Reading 200 large browser-log entries fell from 80.06 to 0.964 ms (98.8%), returning the same bounded result. Selecting prior messages from 2,000 messages of 2 KiB each fell from 1.833 to 0.0195 ms (98.9%). Turn scheduling also wakes when a blocking claim settles, and startup diagnostics expose phase durations. The percentages describe isolated measured operations.",
      },
      {
        id: "scroll-and-status",
        title: "Keep your place during live output",
        description:
          "Scrolling up stays under your control, and provider status better reflects what is actually happening.",
        details:
          "Tool activity, buffering, and reconnects no longer masquerade as live assistant text for scroll following. First-send transitions avoid an empty-home flash, elapsed durations remain stable, read conversations stay read after restart, and orchestrator approval cards are restored. Routine Codex startup messages no longer clutter the transcript; actual errors stay visible.",
      },
      {
        id: "live-file-previews",
        title: "See file changes without reopening the viewer",
        description: "Open file previews and diffs revalidate when workspace files change.",
        details:
          "Text, image, and PDF previews refresh through project file-change subscriptions, while dirty text edits remain protected. Rendered Markdown selections now offer Add to chat, and compaction tool rows have a dedicated icon. Chat card seams are softer.",
      },
      {
        id: "rename-and-preferences",
        title: "Rename tasks directly from the composer",
        description:
          "Use /rename with a title, or let Qooqi generate a title from the conversation.",
        details:
          "/rename My task sets the title directly. Bare /rename generates a title once the task has conversation context, preserving a newer title if another rename wins the race. New chats restore the last-used model and options, and expanded or collapsed sidebar projects stay that way across restarts.",
      },
      {
        id: "simulator-focus",
        title: "Keep simulator activity with its task",
        description:
          "Background simulator work no longer takes focus from the conversation you are using.",
        details:
          "The Automatically open simulator setting lets you disable mirrored-pane auto-opening while continuing to use Simulator.app. Manual opening remains available, and manually closing the pane is respected. Deferred open requests remain associated with their owning task.",
      },
      {
        id: "model-discovery",
        title: "More reliable model lists across providers",
        description:
          "Model discovery shares cached results, bounds retries, and makes failures visible instead of silently falling back.",
        details:
          "Active model selection takes priority over background prefetch. Server discovery deduplicates concurrent requests and isolates catalogs by project and runtime. Pi discovers executable OpenRouter models using native authentication, refreshes OpenCode Zen models with the right protocols and capabilities, and updates its SDK for GLM 5.3 Flash and GPT-6 Astra. Factory Droid usage can read Factory credentials, including supported secure storage.",
      },
      {
        id: "claude-context-and-gateway",
        title: "Let Claude Code choose automatic compaction",
        description: "Auto (Claude Code) is distinct from explicit 200k and 1M overrides.",
        details:
          "Automatic mode leaves compaction resolution to Claude Code; choosing 200k or 1M pins the requested window. Model switches and gateway metadata report the effective context. Claude context usage uses SDK summary mode, avoiding per-turn token-count requests. Shared harness instructions and browser tool schemas are slimmer, and Pi/OpenCode gateway calls accept the corrected schemas.",
      },
      {
        id: "provider-and-git-recovery",
        title: "Recover stalled providers and noisy Git refreshes",
        description:
          "Devin recovery, Windows launches, and checkpoint capture handle more failure cases.",
        details:
          "Stale Devin sessions recover before dispatch, and wedged children can be restarted instead of leaving turns waiting for the full idle budget. Windows Cursor and Devin detection accepts their launch shims; Effect child processes stay hidden and process snapshots accept PID zero. Failed Git remote refreshes back off. A task that initializes a Git repository no longer reports the absent pre-initialization baseline as a capture failure.",
      },
      {
        id: "development-and-site",
        title: "Faster development checks and less idle website work",
        description:
          "Bun 1.4.2 and TypeScript 7 are now the default toolchain, with more parallel CI checks.",
        details:
          "On the recorded seven-workspace comparison using Bun 1.4.2, median typechecking fell from 56.339 to 12.528 seconds cold (77.8%) and from 12.451 to 3.170 seconds incrementally (74.5%). The legacy checker remains available because one Effect barrel-import diagnostic is not covered by the native checker. The website now lives in the monorepo, and its theme synchronization stops an idle observer loop: 427\u2013430 callbacks per 1.1 seconds fell to zero in the isolated browser probe. CI shards unit and browser tests and caches dependency installation; no CI speedup percentage is claimed.",
      },
    ],
  },
  "0.8.1": {
    date: "Sep 2",
    features: [
      {
        id: "claude-fable-5-1",
        title: "Use Claude Fable 5.1 across Claude and Pi",
        description:
          "Claude Fable 5.1 is now a first-class model with the right thinking controls, aliases, context variants, and usage reporting.",
        details:
          "Qooqi lists Fable 5.1 at the top of the Claude catalog and repairs older Pi Anthropic catalogs so the model remains selectable there too. The plain `fable` alias now resolves to 5.1 while explicit Fable 5 selections keep working. Its always-on thinking model exposes Low through Max effort without a fast-mode lane, compatible Cursor context variants are recognized, and Claude usage surfaces now show Fable's dedicated weekly allowance from Anthropic's current scoped-limit response.",
      },
      {
        id: "large-database-startup",
        title: "Open large workspaces with less startup work",
        description:
          "Qooqi avoids redundant sidebar snapshots, dead-turn replay, and oversized SQLite memory budgets during launch.",
        details:
          "The browser now accepts the live shell snapshot and only falls back when one is genuinely missing, including after reconnects. The server prunes unrecoverable open-turn rows instead of replaying and logging them on every boot, stops a failed replay once, and scales SQLite cache and mmap budgets to the machine. On the measured 1.7 GB database, shell snapshot requests fell from three to one and warm server boot-to-listen time fell from 1.06 seconds to 0.53 seconds.",
      },
      {
        id: "devin-active-tool-reliability",
        title: "Keep long-running Devin tools alive",
        description:
          "Quiet but active Devin tools no longer look like abandoned turns, and malformed tool-output requests recover safely.",
        details:
          "A current in-progress tool call now receives its own one-hour idle budget instead of sharing the ordinary 30-minute turn watchdog, with stale events prevented from refreshing the active clock. Qooqi also normalizes Devin's unexpected boolean `get_output.block` field without weakening other ACP messages, and project creation waits for a real task before navigation so superseded routes cannot overwrite newer work.",
      },
      {
        id: "windows-process-runtime",
        title: "Run and stop providers more predictably on Windows",
        description:
          "Provider, Git, updater, voice, terminal, native Windows, and WSL process handling now share one hardened runtime boundary.",
        details:
          "Executable lookup, PATH and PATHEXT handling, `.cmd` and PowerShell launches, WSL working directories, lifecycle diagnostics, and process-tree teardown now follow one implementation. Startup failures retain a typed phase and cause, stop operations reverify process identity before escalation, migration and lock durability use platform-aware filesystem rules, and failure to prove process exit stays visible instead of being reported as success.",
      },
      {
        id: "git-writing-and-composer-polish",
        title: "Keep Git writing and project picking focused",
        description:
          "Git copy is generated only through dedicated backends, while project and composer controls share a cleaner interaction style.",
        details:
          "The Git-writing picker now includes Cursor alongside Codex, OpenCode, and Droid while excluding chat-only agents that lack a safe one-shot generation path. The composer is slightly tighter, picker capsules use consistent hover treatment, and the project reset affordance now matches the folder control without losing its highlighted reset state.",
      },
    ],
  },
  "0.8.0": {
    date: "Sep 1",
    features: [
      {
        id: "devin-acp-provider",
        title: "Work with Devin from the same Qooqi workspace",
        description:
          "Devin CLI joins Qooqi as a first-class ACP provider with its own models, commands, modes, usage, attachments, and MCP configuration.",
        details:
          "Qooqi can start and resume Devin ACP sessions, discover the models and slash commands exposed by the installed CLI, switch Plan mode, compact long conversations, attach files and images, pass compatible MCP servers, and show account usage. Authentication remains owned by Devin through `devin auth login` or its supported API-key environment variables, and provider capabilities are gated so unsupported active-turn steering is never implied.",
      },
      {
        id: "provider-neutral-webmcp",
        title: "Give any capable provider the live browser tools",
        description:
          "WebMCP browser tools are now provider-neutral instead of being tied to one agent runtime.",
        details:
          "Browser sessions expose the same bounded, task-owned WebMCP surface to supported providers, with consistent tool discovery, invocation, timeouts, result shaping, tab ownership, and lifecycle cleanup. This keeps browser work attached to the correct task while allowing more agents to inspect and operate the page Qooqi is already showing.",
      },
      {
        id: "in-thread-find",
        title: "Find anything inside a long conversation",
        description:
          "Press Cmd/Ctrl+F to search the current transcript from a compact floating panel.",
        details:
          "The search walks real transcript messages, highlights matching text, reports the active result and total count, supports previous/next navigation and keyboard shortcuts, and follows matches without confusing tool-only rows with new assistant output. Closing the panel clears the temporary highlights without changing the conversation.",
      },
      {
        id: "fast-live-conversations",
        title: "Models, sidebars, and live replies react faster",
        description:
          "A focused performance pass reduces model-loading delay, sidebar work, toggle churn, and streaming update cost.",
        details:
          "Available models are ready sooner, sidebar projections do less repeated work, visibility changes avoid unnecessary updates, and assistant text follows a simpler live-output path. Auto-scroll now responds to real transcript messages rather than buffering, reconnecting, approvals, or tool-only activity, which avoids feedback loops and unwanted jumps while work is merely pending.",
      },
      {
        id: "queued-reply-reliability",
        title: "Queued follow-ups wait, dispatch, and recover predictably",
        description:
          "Follow-ups no longer race the turn ahead of them or strand work when a task is in the background.",
        details:
          "Qooqi holds a queued follow-up until the previous turn has actually started, promotes work for backgrounded tasks, preserves preview contents while capacity is constrained, resumes from the durable cursor after an idle stop, and prevents duplicated streamed replies. Reconnect and settlement paths converge on the same turn instead of replaying visible text twice.",
      },
      {
        id: "migration-recovery-and-isolation",
        title: "Database upgrades fail safely and explain recovery",
        description:
          "Schema migrations now verify runtime identity, ask before risky recovery, and keep source builds isolated from installed app data.",
        details:
          "A source checkout uses its own development home by default instead of silently opening Stable or Canary state. Migration startup verifies that the launcher and database belong together, creates recoverable backups, records recovery state, and presents deliberate restore or retry choices when an upgrade cannot complete. Existing Stable, Canary, and explicit home-directory behavior remains intact.",
      },
      {
        id: "provider-control-and-context",
        title: "Provider state is controlled by the server and visible in context",
        description:
          "Settings, usage, context changes, update notices, and enabled-provider behavior now agree on what the runtime can actually do.",
        details:
          "Disabling a provider now prevents server lifecycle execution instead of only hiding it in the interface. Usage is available for every enabled provider Qooqi can verify, provider-driven context changes appear in the conversation, routine lifecycle hooks stay out of the transcript, and update notices recover when availability checks overlap or temporarily fail.",
      },
      {
        id: "durable-sidechat-panes",
        title: "Side chats keep their place and relationship",
        description:
          "Parent-linked side chats now survive refreshes and expiry without losing the pane you were working in.",
        details:
          "Side-chat leases and parent relationships are stored durably, docked panes restore against the correct task, and archiving or unarchiving no longer discards an active lease. Expired transient state is reclaimed without confusing a regular child task for a disposable side chat.",
      },
      {
        id: "custom-sidebar-navigation",
        title: "Arrange the sidebar around your workflow",
        description:
          "The main navigation groups can now be reordered and keep that order across windows and restarts.",
        details:
          "Drag the configurable sidebar destinations into the order that suits you. The preference synchronizes through shared local storage, tolerates additions and older saved values, and preserves sensible defaults when stored data is incomplete or invalid.",
      },
      {
        id: "file-actions-and-previews",
        title: "Files open, reveal, copy, and preview more reliably",
        description:
          "Edited-file cards and workspace references have clearer actions and better path handling.",
        details:
          "macOS users can reveal a file in Finder, every platform can copy its path, and Open actions are separated from file management. Missing relative references no longer become misleading chips, valid absolute paths render as badges, dot-prefixed images and attachments are accepted, preview contents survive constrained queues, and numeric PDF destinations resolve to the intended page.",
      },
      {
        id: "kilo-to-opencode-migration",
        title: "Kilo Code data moves safely to OpenCode",
        description:
          "The retired Kilo Code provider has been removed, with existing Kilo tasks and preferences migrated to OpenCode.",
        details:
          "The database migration preserves provider sessions and task history while translating the provider kind. Follow-up compatibility handling also moves favorite providers and saved editor-tab state, so older installations do not retain broken Kilo selections after upgrading.",
      },
      {
        id: "git-terminal-and-thread-correctness",
        title: "Git, terminal shortcuts, and task metadata stay attached",
        description:
          "Pull-request attribution, creation time, terminal numbering, and final replies now resolve against the correct task.",
        details:
          "Pull requests are attributed to the owning thread rather than a neighboring checkout, created-at ordering remains stable, numbered terminal shortcuts select the intended tab, and the final assistant response remains self-contained after segmented or folded output. Factory Droid can also generate Git commit and pull-request text through the shared action flow.",
      },
      {
        id: "security-boundary-hardening",
        title: "Paths, networks, payloads, and credentials fail closed",
        description:
          "A broad boundary audit closes prototype, path, byte-limit, loopback, retry, and temporary-credential edge cases.",
        details:
          "Untrusted object keys cannot mutate prototypes, Windows drive-relative paths are rejected while drive roots remain valid, UTF-8 limits count bytes without splitting characters, IPv4-mapped addresses cannot bypass network policy, Retry-After values are validated and bounded, empty streamed chunks settle correctly at limits, and provider credential files use isolated temporary locations.",
      },
      {
        id: "platform-update-safety",
        title: "Desktop updates and platform paths are safer",
        description:
          "Electron, backend shutdown, Windows home paths, and source-launch identity received release-focused fixes.",
        details:
          "Electron is upgraded to 43.4.1 to include the fix for CVE-2026-70608. POSIX desktop updates now shut the backend down gracefully before replacement, Windows home paths abbreviate consistently, and source validation uses the working directory only when no stronger launcher digest is available.",
      },
      {
        id: "provider-lifecycle-integrity",
        title: "Provider resumes, compaction, and versions keep their identity",
        description:
          "Replay gates and exact provider metadata prevent stale lifecycle work from appearing as new activity.",
        details:
          "ACP load replay is suppressed until the restored session is ready, native resume is gated by the provider's real capability, Claude Auto variants match exact context limits and fail closed, compaction refreshes usage from the new boundary, long-message pagination is lossless and Unicode-safe, and prerelease provider versions retain their complete identifiers.",
      },
    ],
  },
  "0.7.3": {
    date: "Aug 21",
    features: [
      {
        id: "safe-quit-and-resume",
        title: "Quit without silently abandoning running chats",
        description:
          "Qooqi now shows every chat still working before the desktop app closes and can continue eligible work on the next launch.",
        details:
          "The quit dialog lists live chats and remembers whether automatic resume is enabled. When you confirm, Qooqi records the exact in-flight turns before interrupting them, then starts one guarded continuation per unchanged chat after restart. Completed, archived, deleted, replaced, or otherwise advanced work is skipped, and a bounded fallback still lets the app quit if the local server cannot acknowledge the resume record.",
      },
      {
        id: "floating-in-chat-browser",
        title: "Keep the browser over the conversation",
        description:
          "The task browser can now float inside the chat instead of taking over the right sidebar.",
        details:
          "The floating panel shares the task's existing browser tabs and session, opens automatically when an agent requests the browser, and can be dragged, resized from every edge, closed, or returned to the sidebar. Its bounds stay inside the visible chat surface, new tabs use the current page's context more predictably, and the hidden dock remains preview-only so one live browser guest is never driven by two surfaces.",
      },
      {
        id: "all-provider-usage",
        title: "See usage for every signed-in provider",
        description:
          "Provider usage is no longer limited to Codex and Claude; Settings and in-context meters now cover every authenticated runtime Qooqi can verify.",
        details:
          "Qooqi adds account or quota views for Antigravity, Cursor, Grok, OpenCode, and locally authenticated providers, while keeping Codex and Claude's detailed windows. Provider-specific adapters use local credentials or documented account endpoints, share cached snapshots, retain useful stale data through transient failures, apply bounded cooldowns after rate limiting, and explain when a provider exposes sign-in state but no machine-readable quota.",
      },
      {
        id: "runtime-performance-pass",
        title: "Lower CPU, GPU, memory, and Git overhead",
        description:
          "A measured performance pass cuts work in the renderer, sidebar, Git statistics, runtime-event pipeline, and idle provider discovery.",
        details:
          "Streaming updates avoid repeated full-array scans and unnecessary visual effects, Git diff statistics are aggregated in one pass, runtime-event handling performs fewer repeated traversals, sidebar spinners pause when hidden, and animated translucency costs less. The server also trims idle Codex discovery sessions sooner while extending the grace period when real requests arrive, reducing process-tree memory without interrupting active model discovery.",
      },
      {
        id: "windows-wsl-and-title-bar",
        title: "Windows and Linux workspaces feel more native",
        description:
          "WSL repositories, UNC paths, taskbar icons, and desktop chrome now behave like first-class platform paths and controls.",
        details:
          "On Windows, a project opened through \\\\wsl.localhost or \\\\wsl$ launches provider commands inside the selected distribution with a Linux cwd, while local-folder mentions and the project browser recognize UNC and Windows home paths. Runtime icon changes now refresh the shell-visible taskbar icon. Windows and Linux users can also switch between Qooqi's custom title bar and the system title bar from Appearance, with an explicit restart to apply the frame change.",
      },
      {
        id: "headless-server-distribution",
        title: "Run and inspect Qooqi without the desktop shell",
        description:
          "GitHub releases now include a versioned headless server tarball, and the CLI can verify whether a server is reachable and ready.",
        details:
          "The release pipeline builds qooqi-server-<version>.tar.gz from the same source and web client as the desktop release. The new `qooqi server status` command discovers the persisted local runtime or accepts an explicit HTTP(S) URL, verifies the runtime identity, probes `/health`, reports projection readiness, supports JSON output, and exits non-zero when the server is unreachable or not ready.",
      },
      {
        id: "cross-provider-side-chats",
        title: "Send a side chat to another provider",
        description:
          "`/side` can now target a different installed provider without moving the main conversation.",
        details:
          "Use `/side <provider> <prompt>` with a provider kind or display name. Qooqi validates the requested provider against the runtimes currently available to the task, removes the provider token from the child prompt, and keeps the existing guarded side-chat creation and source relationship. Omitting the provider continues to open the side chat on the current runtime.",
      },
      {
        id: "provider-runtime-correctness",
        title: "Provider turns keep their real text, tools, and children",
        description:
          "Antigravity, OpenCode, Cursor, and Grok received focused lifecycle and option fixes.",
        details:
          "Antigravity now streams tool cards, settles completed turns, routes subagents into child threads, and keeps background task turns alive instead of killing the CLI. OpenCode preserves raw streamed assistant text. Cursor no longer leaves fast mode or Grok HIGH reasoning stuck after their controls are disabled, preserves fallback model options, and Grok's effort picker follows the live CLI model ladders.",
      },
      {
        id: "diagnostic-secret-hardening",
        title: "Diagnostics reveal less and reject ambiguous input",
        description:
          "Process, provider, environment, URL, and fixture diagnostics now apply a broader fail-closed credential policy.",
        details:
          "Qooqi redacts quoted, wrapped, truncated, serialized, reordered, compact, URL-embedded, and shell-composed secret forms; bounds sanitizer traversal; preserves safe numeric diagnostic tokens; and keeps OpenAI credentials out of restricted provider children. Duplicate Origin headers, off-origin WebSocket token injection, high-water cursor violations, unterminated credentials, and ambiguous command substitutions are rejected instead of being interpreted optimistically.",
      },
      {
        id: "workspace-and-landing-flow",
        title: "Find files and start work with fewer corrective clicks",
        description:
          "Workspace search ranks and presents results more clearly, while project scripts are available again from the empty landing view.",
        details:
          "File search now emphasizes fuzzy matches, keeps the most useful parent path visible, limits mounted rows, debounces server work, and opens directories directly in Explorer. The landing composer and project controls share a flatter, more consistent visual treatment, muted labels and disclosure contrast are normalized, and project script shortcuts remain accessible before a chat exists.",
      },
      {
        id: "approval-worktree-and-route-safety",
        title: "Repeated actions and restored state converge safely",
        description:
          "Approvals, managed worktrees, feature flags, and route restoration now have stronger replay and ownership fences.",
        details:
          "Duplicate approval responses are rejected durably at the serialized decider. Permanent deletion reclaims only Qooqi-owned managed worktrees and preserves unowned paths. Malformed cached feature flags reset instead of leaving stale values, route restoration ignores snapshots from superseded refreshes, and large projection repair stops thrashing when the state is already being repaired.",
      },
      {
        id: "stream-and-path-integrity",
        title: "Text, paths, attachments, and origins survive edge cases",
        description:
          "Several low-level boundaries now preserve exact data instead of corrupting, truncating, or misclassifying it.",
        details:
          "Process output and bounded runtime text preserve UTF-8 characters split across chunks, multi-dot attachments keep their final extension, Windows workspace comparisons ignore case, Codex prerelease versions retain every hyphenated segment, malformed Claude auth JSON fails closed, missing provider commands are classified consistently, and duplicate HTTP Origin headers are refused.",
      },
      {
        id: "desktop-and-simulator-compatibility",
        title: "Desktop replies and simulator support recover more cleanly",
        description:
          "Background completions appear without reloads, terminal fences settle at the right reply, and Xcode 27 beta remains usable.",
        details:
          "The web client keeps a completed assistant reply attached to its terminal fence until the final post-settle text arrives, including work that finishes in the background. Xcode 27 beta's relocated SimulatorKit framework is discovered by the iOS device helper, and browser navigation guidance now accurately distinguishes supported localhost and file behavior from genuinely blocked destinations.",
      },
      {
        id: "interface-polish-and-model-pickers",
        title: "A calmer shell with clearer model choices",
        description:
          "Sidebar surfaces, the landing composer, quit confirmation, and provider pickers received a cohesive visual and interaction pass.",
        details:
          "Translucent surfaces have fewer seams and better light/dark contrast, the quit dialog now matches the command palette, and empty-landing controls sit flush with the composer. Claude models sort by their live catalogue order, picker menus have more room for full names, and provider metadata is enforced exhaustively so new runtimes cannot silently miss required UI descriptions.",
      },
    ],
  },
  "0.7.2": {
    date: "Aug 15",
    features: [
      {
        id: "ios-simulator-pane",
        title: "Build and test iOS apps beside the conversation",
        description:
          "The new iOS Simulator pane gives you and supported agents one live, interactive device surface inside Qooqi.",
        details:
          "On macOS, Qooqi can boot and attach simulators, stream their display, install and launch apps, tap, swipe, type, press hardware controls, save screenshots, record the view, and inspect accessibility elements. The source-shipped helper compiles with your selected Xcode, runs in a constrained sandbox, drops slow frames instead of blocking RPC traffic, and reclaims Qooqi-owned devices after crashes.",
      },
      {
        id: "persistent-autonomous-goals",
        title: "Give a thread a goal and let it keep going",
        description:
          "Persistent goals stay visible, timed, and active across turns, with pause, resume, achievement, and recovery controls.",
        details:
          "Use /goal or the stacked composer panel to set an objective. Qooqi carries it through provider turns, restarts, retries, and subagent steering, records completed goals, and can automatically start the next continuation after clean completion. Queued user work, approvals, Plan mode, interrupts, failures, timeouts, and repeated blockers all have explicit priority and pause rules so autonomy does not become an uncontrolled loop.",
      },
      {
        id: "stacked-pull-requests",
        title: "See and manage the whole pull-request stack",
        description:
          "Pull-request rows and details now understand stack position, order, readiness, navigation, and merge outcomes.",
        details:
          "Stack badges show where each PR sits, the detail view opens an ordered navigator, and merge copy accounts for drafts, conflicts, and incomplete stack data. Qooqi uses GitHub's asynchronous merge path when available, falls back safely where needed, and refreshes repository-wide PR state after a stack mutation.",
      },
      {
        id: "evidence-first-debug-mode",
        title: "Debug with an evidence-first workflow",
        description:
          "A new Debug mode guides the selected agent through observe, reproduce, investigate, fix, and verify.",
        details:
          "Debug is available from the mode menu and /debug, persists across drafts, turns, forks, handoffs, queues, and restarts, and keeps the current runtime permissions. It budgets its instructions across providers, asks structured reproduction questions where supported, and explicitly prevents unverified success claims or invisible assumptions about external state.",
      },
      {
        id: "workspace-file-and-code-search",
        title: "Search files and code across the workspace",
        description:
          "Open files by name with Cmd/Ctrl+P or search matching source lines with Cmd/Ctrl+Shift+F.",
        details:
          "The new command palette ranks file-name matches and provides bounded, grep-style content results with path, line number, and matching text. Search respects the workspace index and ignored files, skips binary content, stays scoped to the active project, and opens the selected result in the right-dock file pane.",
      },
      {
        id: "universal-native-forks",
        title: "Fork from the exact message across more providers",
        description:
          "Message-level forks now preserve their source visually and use native provider forks wherever the runtime supports them.",
        details:
          "Claude, Cursor, Droid, Grok, and OpenCode join Codex with centralized capability checks, timeouts, cleanup, cursor handling, and in-flight-turn protection. A source divider links back to the original conversation, turn counts and resumability metadata survive, and retained transcript reconstruction remains the safe fallback when native forking is unavailable.",
      },
      {
        id: "automation-failure-controls",
        title: "Automations explain failures and stop on your terms",
        description:
          "Choose how many consecutive failures an automation should tolerate, or let it keep retrying indefinitely.",
        details:
          "Failure counts, disable reasons, and timestamps are now durable; a successful run resets the count, hitting the threshold requires an explicit re-enable, and manual reruns keep the evidence intact. Inline creation and editing fields, clearer risk confirmation, optimistic concurrency, and visible disabled-state explanations make the policy easier to understand and safer to change.",
      },
      {
        id: "large-history-and-streaming-performance",
        title: "Large histories start faster and live output does less work",
        description:
          "Projector replay and the visible streaming pipeline received a measured performance pass.",
        details:
          "SQLite replay now keeps its primary-key range scan and uses bounded cache and memory-map settings; on the documented 2.9 GB fixture, a lagging replay fell from several minutes to about 24 seconds. Streaming text commits are batched, bottom-follow keys stay stable, layout reads and scroll work are coalesced, store selectors are narrower, and a production-path benchmark now covers the complete event-to-transcript pipeline.",
      },
      {
        id: "truthful-provider-activity",
        title: "Provider activity stays visible even when it is unfamiliar",
        description:
          "Oversized and previously unmapped runtime events no longer disappear or quarantine an otherwise healthy session.",
        details:
          "Large event payloads are bounded and truncated while retaining their diagnostic meaning, unknown events surface through a safe fallback row, stale-generation terminal events settle the owning turn, and OpenCode tool titles and lifecycle detail parsing are normalized before persistence.",
      },
      {
        id: "ordered-transcript-progress",
        title: "Transcript progress reads in the order it happened",
        description:
          "Assistant text, tools, reasoning, task progress, change summaries, and footer actions now form a clearer sequence.",
        details:
          "Text segments interleave with tool rows using provider event order, compacted reasoning stays anchored to its first update, repeated task-list updates collapse into one progressing row, the turn changes card appears before footer actions, and streamed text no longer repeatedly re-arms bottom-stick or redundant highlight scrolling.",
      },
      {
        id: "safer-drafts-branches-and-git-actions",
        title: "Drafts, branches, diffs, and Git actions keep their context",
        description:
          "Switching tasks or repositories is less likely to lose a draft, branch, diff selection, or action explanation.",
        details:
          "New-chat drafts survive thread switches, local branches remain attached during resume, branch mismatches settle before send, Pull appears when upstream is ahead, Git diff previews follow the selected file, worktree cancellation stays durable, and the shared commit/push/PR dialog keeps disabled reasons while presenting more direct primary actions.",
      },
      {
        id: "provider-model-and-usage-resilience",
        title: "Model and usage discovery fails smaller",
        description:
          "One malformed model or very large local Codex archive no longer destabilizes an entire catalogue or usage refresh.",
        details:
          "Qooqi isolates invalid descriptors, warms every available provider catalogue for new threads, shows installed providers, exposes Pi's maximum thinking level, and turns unknown rate-limit windows into readable labels. Codex usage scans now read archives backward in bounded 64 KiB chunks and skip oversized records without loading entire session files into memory.",
      },
      {
        id: "adjustable-chat-and-file-actions",
        title: "Tune the reading width and act on file links",
        description:
          "Choose a focused, standard, or wide chat column and use context actions directly from file references.",
        details:
          "Chat width is persisted as a visual preference, while Markdown file links can copy their path, open in Qooqi, or reveal supported workspace references. File and snippet search use the same direct-to-file workflow for a more consistent navigation path.",
      },
      {
        id: "desktop-platform-polish",
        title: "Desktop behavior is more native across macOS and Windows",
        description:
          "Dock and taskbar icons, terminal startup, updater shutdown, timestamps, and action glyphs received a platform-focused pass.",
        details:
          "macOS can follow appearance with a dark dock icon, Windows refreshes its taskbar icon after runtime changes and starts Bun PTYs reliably, updater failures no longer erase quit intent, and message metadata now adds day or date context when a time alone would be ambiguous. Sidebar and turn-action icons were simplified and aligned.",
      },
      {
        id: "replay-and-queue-recovery",
        title: "Interrupted and replayed work converges more reliably",
        description:
          "Queue promotion, snapshot replay, terminal settlement, and goal recovery now preserve durable ordering through restarts and races.",
        details:
          "Queued turns can be promoted replay-safely, stalled projection cursors escape permanent resnapshot loops, superseded projections retain retry backoff, terminal sessions can retry eligible goals, and pause or blocked transitions fence automatic continuation before user interrupts or newer work can be overtaken.",
      },
      {
        id: "release-pipeline-hardening",
        title: "Release publication has stricter, clearer gates",
        description:
          "The release workflow now uses least-privilege permissions, clean-lane checks, deterministic Windows setup, and scoped unsigned exceptions.",
        details:
          "Publication policy is explicit about when a release can proceed, Windows dependency installation is stabilized, and an unsigned Windows build must still pass packaging, provenance, startup smoke, and artifact-upload checks under an exact version-scoped exception.",
      },
    ],
  },
  "0.7.1": {
    date: "Aug 9",
    features: [
      {
        id: "startup-reconnect-recovery",
        title: "Large histories start and reconnect without a fixed deadline",
        description:
          "Qooqi now keeps waiting for a healthy backend and recovers late connections instead of giving up while a large history is still loading.",
        details:
          "Desktop readiness is cancellable but no longer capped by a fixed timeout, WebSocket reconnects use bounded backoff, and orchestration replay filters irrelevant events before decoding them. Startup, resume, and late-event handling now converge without turning a slow database into a false failure.",
      },
      {
        id: "live-git-and-pr-state",
        title: "Branches and pull requests stay in sync while agents work",
        description:
          "Task metadata now follows branch, worktree, push, and pull-request changes as they happen.",
        details:
          "A dedicated Git metadata reactor propagates mid-turn repository changes, recognizes task branches and pull requests more reliably, and repairs stale merged-PR badges. Refresh work is serialized and coalesced so commit, push, and PR actions are not blocked by competing background reads.",
      },
      {
        id: "complete-pr-creation",
        title: "Create PR can finish the whole publishing flow",
        description:
          "The PR dialog can commit the intended changes, push the branch, and open the pull request as one guided action.",
        details:
          "The flow has clearer draft and ready-for-review actions, safer branch and upstream handling, progress-aware controls, and refresh behavior that detaches after the terminal Git action succeeds instead of leaving the UI stuck while metadata catches up.",
      },
      {
        id: "editable-explorer",
        title: "Edit and save files directly from Explorer",
        description:
          "Workspace previews are now useful for small code and text edits without leaving Qooqi.",
        details:
          "Explorer file previews support editing, dirty-state tracking, guarded saves, clearer breadcrumbs, and safer path validation. Image overlays and preview layering were also corrected so file inspection remains usable beside the native browser and docked tools.",
      },
      {
        id: "provider-usage-cache",
        title: "Usage limits load faster and survive transient failures",
        description:
          "Provider usage is fetched once on the server and shared consistently across the sidebar and Settings.",
        details:
          "Claude and Codex credential refresh, keychain fallback, request joining, identity-scoped caching, throttling, and stale-but-healthy snapshot retention were hardened. A temporary provider or network failure no longer wipes a previously verified usage view.",
      },
      {
        id: "provider-session-reliability",
        title: "Provider sessions recover from more real-world failures",
        description:
          "Codex, Claude, OpenCode, Grok, Kilo, Antigravity, and ACP sessions now settle and resume more predictably.",
        details:
          "This release adds focused recovery for transient Grok storage and Kilo credential failures, OpenCode host-policy reinjection and Windows launching, Antigravity cancellation, AskUserQuestion replies, handoff eligibility, inline API keys, model discovery, and late terminal events.",
      },
      {
        id: "calmer-live-transcript",
        title: "Long and streaming conversations do less unnecessary work",
        description:
          "Live output remains visible while background polling, subscriptions, and timeline layout are more selective.",
        details:
          "Runtime polling adapts to activity, thread subscriptions are retained only where needed, replay avoids duplicate persistence, and timeline rows guard against painted overlap. Loading and Working labels now follow the real send and stream lifecycle instead of sticking after acknowledgements are lost or a live turn is taken over.",
      },
      {
        id: "worktree-controls-and-forks",
        title: "Worktree setup is visible, cancellable, and easier to recover",
        description:
          "See setup progress, cancel before dispatch, or open a local checkout when that is the better path.",
        details:
          "Automatic branch creation and attachment were restored, setup races were closed, worktree activity is easier to identify, and imported Codex history can now create a real fork while preserving the source relationship. The configured Git model is also used when naming new worktree branches.",
      },
      {
        id: "appearance-personalization",
        title: "Choose the desktop icon and preview themes visually",
        description:
          "Settings now includes native-style app icon choices and a compact theme mockup picker.",
        details:
          "Desktop icon selection persists through renderer startup and updates the packaged macOS presentation. Theme, shortcut, sidebar, composer glass, and translucent surface layouts were tightened, including production-safe backdrop filtering and better fallbacks where native transparency is unavailable.",
      },
      {
        id: "faster-project-and-keyboard-workflows",
        title: "Project and keyboard workflows need fewer corrective clicks",
        description:
          "Project search focuses immediately, and terminal and side-chat shortcuts behave more predictably.",
        details:
          "The shared project picker keeps its existing shell while focusing its search field on open. Conditional shortcut edits, keybinding capture, side-chat terminal exits, and shortcut settings were hardened so platform-specific combinations do not silently replace unrelated bindings.",
      },
      {
        id: "clearer-feedback-and-release-history",
        title: "Errors, confirmations, and release notes are easier to find",
        description:
          "Task errors now appear as toasts, routine notices remain visible longer, and past releases are available from Help.",
        details:
          "Shared toast providers now default to a 10-second dismissal while preserving explicitly persistent notices. Error banners moved into the common toast path, copying the active task ID has a dedicated shortcut, and the sidebar Help menu now opens the complete in-app release history.",
      },
      {
        id: "cross-platform-rendering-fixes",
        title: "Windows, Markdown, images, and pull-request views are sturdier",
        description:
          "Several small but disruptive platform and rendering failures have been removed.",
        details:
          "Windows OpenCode shim spawning and terminal activity detection were corrected, malformed GitHub-flavored Markdown tables are repaired before rendering, image overlays stack above the browser correctly, PR comments parse more consistently, and diff statistics can use an optional red/green presentation.",
      },
    ],
  },
  "0.6.7": {
    date: "Aug 5",
    features: [
      {
        id: "github-project-import",
        title: "Start directly from a GitHub repository",
        description:
          "Create a project from a GitHub URL or repository name and let Qooqi prepare the local checkout for you.",
        details:
          "The new GitHub source in the project dialog validates repository and folder names, uses your GitHub CLI access, reports clone progress, reuses compatible checkouts, and recovers safely from cancellation or a failed registration without leaving an ambiguous project behind.",
      },
      {
        id: "stable-side-chats",
        title: "Side chats stay focused and dependable",
        description:
          "Opening a side chat is more reliable, and moving between its tab, dock, and source task keeps the right conversation in view.",
        details:
          "Side-chat creation now has one shared path with prompt deduplication, safer snapshot retention, and clearer recovery when activation races the new task. Dock navigation and tab presentation were simplified, while temporary user messages keep a distinct dashed treatment until the task becomes permanent.",
      },
      {
        id: "runtime-recovery",
        title: "Interrupted work settles more cleanly",
        description:
          "Tasks are less likely to remain stuck or replay the wrong command after a provider restart, delayed event, or partial failure.",
        details:
          "Unreplayable runtime commands are quarantined instead of being dispatched again, terminal provider events reconcile against durable turn state, pending interactions settle against the owning request, and stale lifecycle updates are fenced before they can overwrite newer task state.",
      },
      {
        id: "terminal-routing-and-exit",
        title: "Terminal context goes to the right chat",
        description:
          "Add to chat now targets the composer beside the terminal you used, and a normal shell exit closes only that finished tab.",
        details:
          "Terminal selection actions use a scoped composer registry across the drawer and right dock. Naturally exited sessions clear their activity without a destructive-close prompt, placeholder cleanup, or a duplicate fallback exit command, while live tabs remain untouched.",
      },
      {
        id: "durable-previews-and-subscriptions",
        title: "Open work stays visible with less background churn",
        description:
          "File previews and task details now survive more project-path changes while inactive conversations consume less subscription work.",
        details:
          "Image, PDF, and workspace previews can relocate safe out-of-root references back into the active project, visible transcript state is retained through overlapping refreshes, and thread-detail subscriptions are narrowed to the conversations that actually need live detail.",
      },
      {
        id: "attention-aware-notifications",
        title: "Notifications respect where your attention is",
        description:
          "Completion alerts stay quiet while Qooqi is in front of you, and provider update notices refresh more reliably when you return.",
        details:
          "Foreground detection now includes the native browser pane, toast visibility follows side-chat dock and split routes, and provider update checks retry on focus with fresher scheduling so stale availability does not linger in the sidebar.",
      },
    ],
  },
  "0.6.6": {
    date: "Aug 4",
    features: [
      {
        id: "browser-annotation-rebuild",
        title: "Point at exactly what should change",
        description:
          "The visible-browser annotation tool can now inspect page elements and keeps your markers stable while you navigate and refine a request.",
        details:
          "Element inspection captures clearer geometry and presentation context, markers survive hash navigation and compatible document-key changes, and collapsed or invalid targets are handled safely. The overlay, inspector radii, annotation action, and review labels were polished so selecting and sending precise page feedback feels more dependable.",
      },
      {
        id: "faster-reliable-mic-mode",
        title: "Mic mode starts faster and stops cleanly",
        description:
          "Voice capture now does less work on the main thread, warms the transcription path earlier, and behaves predictably when you stop or cancel.",
        details:
          "Recording uses a streamlined encoding path with measured performance coverage, safer startup and shutdown races, guarded authentication and upload admission, and a clearer send-style stop control. Cancel now discards the recording, while fallback transcription remains available when the preferred path cannot be used.",
      },
      {
        id: "reliable-human-interactions",
        title: "Approvals and questions settle once",
        description:
          "Permission prompts and other requests for your input are less likely to linger, reappear, or acknowledge the wrong task.",
        details:
          "Human interactions are now fenced to the owning provider request and turn across Claude and OpenCode. Resolved guards remain resolved, stale cross-turn requests are ignored, retryable interactions stay visible, and OpenCode permission replies wait for a real acknowledgement before Qooqi clears them.",
      },
      {
        id: "provider-skills-and-models",
        title: "Installed skills and favourite models stay discoverable",
        description:
          "Qooqi now finds installed Claude plugin skills and keeps similarly named favourite models tied to the correct provider.",
        details:
          "Claude plugin discovery respects install precedence and Windows path boundaries. Model metadata from Pi extensions is normalized without losing resolvable identities, favourite entries distinguish providers, and model-cost context remains accessible in the picker.",
      },
      {
        id: "smoother-chat-arrivals",
        title: "New messages arrive with less visual churn",
        description:
          "Opening a conversation is bounded even when deferred work stalls, and a sent message now glides to its reading anchor instead of teleporting.",
        details:
          "Deferred chat mounting has a tested maximum delay. Transcript anchoring uses one monotonic animation clock and a fixed ease-out path, preserves the common non-virtualized route, refreshes recent activity more reliably, and avoids measurement or sidebar updates turning into scroll feedback.",
      },
      {
        id: "accurate-completion-signals",
        title: "Completion alerts mean the task really completed",
        description:
          "Qooqi no longer treats interrupted or errored work as a successful completion or repeats an alert as timestamps change.",
        details:
          "Completion identity is now tied to the turn rather than mutable session fields, stale snapshots cannot settle the active turn, and notification deduplication remains stable as status projections converge.",
      },
    ],
  },
  "0.6.5": {
    date: "Aug 2",
    features: [
      {
        id: "sidebar-activity-inbox",
        title: "See what needs attention from one Activity view",
        description:
          "Switch the sidebar to a compact task inbox that keeps running work, input requests, failures, and recently finished tasks easy to scan.",
        details:
          "Activity groups tasks by urgency and recency, keeps important pinned work visible, supports project-scoped filtering, and opens new chats in the latest relevant project. Status indicators settle predictably, stale filters recover to all projects, and the selected view stays in sync across tabs.",
      },
      {
        id: "reliable-task-lifecycle",
        title: "Tasks settle and recover more reliably",
        description:
          "Conversation state now stays closer to the provider's real lifecycle through starts, reconnects, handoffs, and delayed events.",
        details:
          "Session orchestration now fences more stale updates, repairs workspace metadata immediately after a worktree handoff, keeps runtime activity attributed to the correct task, and strengthens recovery when provider or projection state arrives out of order.",
      },
      {
        id: "calmer-transcript-control",
        title: "Take back scroll control instantly",
        description:
          "Touching the transcript during an automatic jump now stops smooth scrolling at the current position instead of fighting your input.",
        details:
          "The transcript cancels both native and virtual-list scroll state at the visible offset, guards late tail-settle work after user takeover or task replacement, and preserves the simpler non-virtualized path for ordinary conversation sizes.",
      },
      {
        id: "safer-composer-images",
        title: "Image attachments fail more safely",
        description:
          "Large or awkward images are prepared more defensively before they enter a prompt, with clearer limits and fewer browser-worker edge cases.",
        details:
          "Composer image handling now bounds resize attempts, keeps worker communication scoped correctly, and hardens attachment intake so unsupported or oversized payloads fail predictably instead of destabilizing the draft.",
      },
      {
        id: "sidebar-and-tool-polish",
        title: "Sidebar and tool details are easier to read",
        description:
          "Surface switching, task hover cards, browser tool rows, and active states received a focused visual and accessibility pass.",
        details:
          "The sidebar surface picker has calmer styling, thread cards keep their active state while hovered, browser actions use clearer presentation, Search is located by its accessible name, and urgent or completed states stay legible in dense task lists.",
      },
    ],
  },
  "0.6.4": {
    date: "Aug 1",
    features: [
      {
        id: "visible-browser-control",
        title: "Agents can use the visible browser",
        description:
          "Let supported agents navigate and operate the same browser surface you can see, with tabs, snapshots, screenshots, input, dialogs, and workspace-safe file transfer.",
        details:
          "The browser bridge is provider-agnostic and session-scoped: it reuses Qooqi's visible Electron WebView, cookies, and authenticated state instead of creating a hidden browser. Agents get bounded semantic snapshots, trusted clicks, typing, key presses, scrolling, selection, dragging, waits, and page diagnostics, while navigation, target refs, timeouts, popup sign-in, uploads, and download approval boundaries stay explicit.",
      },
      {
        id: "browser-dom-annotations",
        title: "Annotate the page before you ask",
        description:
          "Select elements in the visible browser and send compact, redacted annotations with your message so an agent knows exactly what you mean.",
        details:
          "Annotations preserve bounded element role, name, text, selector, and page context, support multiple marks with a compact overflow row, survive drafts and transcript rendering, and keep exact-page affinity local. Untrusted page data is clearly separated from user instructions and document-only metadata is removed before provider injection.",
      },
      {
        id: "runtime-modes-and-autonomy",
        title: "Choose how much autonomy each run has",
        description:
          "Pick Approval required, Auto, or Full access when the selected provider and model support it, with clearer model, effort, and approval controls.",
        details:
          "Runtime mode is validated before dispatch, and automation or delegated work cannot silently escalate its privilege. Codex and Claude Code expose Auto only when capability is confirmed; unsupported or unknown capabilities fail closed to approval-required. The composer and model pickers now explain the effective mode and pending approvals more clearly.",
      },
      {
        id: "native-turn-steering",
        title: "Steer live turns without breaking the transcript",
        description:
          "Send guidance into a running Codex or Claude turn, or keep follow-ups queued, while the current task remains correctly attributed.",
        details:
          "Native steer calls travel through provider-aware command handling, runtime activity projection, and lifecycle fencing. Sent user messages, live assistant answers, child work, and terminal events stay attached to the right turn across late or replayed updates, interruptions, and provider restarts.",
      },
      {
        id: "stable-streaming-chat",
        title: "Streaming conversations stay anchored",
        description:
          "Long or fast responses no longer yank the viewport away from the point you are reading.",
        details:
          "Tail following now uses one shared anchor path across estimated and virtualized rows, sent-message reveals, and native browser end-space. New real transcript messages drive auto-follow; tool rows, buffering, measurements, and reconnect-only updates no longer impersonate user-visible message arrivals.",
      },
      {
        id: "lighter-reconnects",
        title: "Reconnects use less bandwidth and recover more state",
        description:
          "Qooqi negotiates one authenticated connection, compresses large traffic, and resumes thread detail from a cursor when possible.",
        details:
          "A single handshake negotiates compatibility and permessage-deflate; delta-capable subscriptions replay from safe cursors with conservative snapshot fallback; precompressed web assets and cache headers speed first loads. Hydration also reads durable projections directly, retries missing snapshots after timed-out starts, and keeps provider notification drains alive until sessions settle.",
      },
      {
        id: "right-dock-launcher",
        title: "Open workspace tools from one right dock",
        description:
          "A new launcher puts review, terminal, browser, files, side chat, and source control one click away without crowding the composer.",
        details:
          "Dock panes open at a stable half-shell split, keep live terminal state mounted when switching, and gate tools on the current project and repository. Missed draft promotions are recovered during event routing, so a message is less likely to disappear when the dock or task changes.",
      },
      {
        id: "provider-capability-clarity",
        title: "Provider choices show their real capabilities",
        description:
          "Model discovery and runtime menus stay useful across cold starts, Claude capabilities, and mixed provider sessions.",
        details:
          "Claude models can be discovered on a cold start, model and effort options use capability-aware ordering and labels, and thread hover cards expose the active provider and model context. Unknown provider update statuses no longer break self-update flows, and Antigravity returns a decision for inactive hook requests instead of launching Qooqi.",
      },
      {
        id: "repository-aware-git-workflows",
        title: "Git workflows explain what needs attention",
        description:
          "When a branch is behind upstream, Environment surfaces Pull before risky actions, and generated PR bodies can follow repository templates.",
        details:
          "Git action availability now uses one consistent upstream and working-tree state model. PR generation discovers applicable `.github` templates, removes boilerplate instructions, and asks the selected provider to fill the repository's own sections while preserving the fallback body when none exists.",
      },
    ],
  },
  "0.6.3": {
    date: "Jul 27",
    features: [
      {
        id: "responsive-stop-controls",
        title: "Stop stays responsive under load",
        description:
          "Interrupt and stop actions now take priority over new work, even when a busy Qooqi server has filled its ordinary command queue.",
        details:
          "Control, user, and background commands now use separate admission priorities while preserving reserved capacity for recovery. Provider calls and lifecycle locks are bounded too, so one wedged session cannot hold every other task hostage, and failed stop requests now surface an actionable error instead of silently leaving the UI spinning.",
      },
      {
        id: "compensating-checkpoint-reverts",
        title: "Undo can recover from a partial failure",
        description:
          "File and conversation reverts now preserve a rescue snapshot before changing your worktree and restore it if the provider rollback fails.",
        details:
          "Reverts validate checkpoints before mutation, work without a live provider session, retry their deterministic completion step, and clean up managed refs only after the operation commits. Grouped file-change cards undo newest-first, while failures identify any retained rescue ref so recovery remains explicit.",
      },
      {
        id: "durable-session-settlement",
        title: "Interrupted sessions settle cleanly",
        description:
          "Turns are less likely to remain stuck as running after terminal provider events, restarts, stale resumes, or delayed lifecycle updates.",
        details:
          "Qooqi retains enough turn identity to settle late Claude results, fences stale lifecycle generations, reconciles durable provider commands and runtime events, and aligns Codex, Claude, Cursor, and ACP session ownership through start, stop, reconnect, and restart boundaries.",
      },
      {
        id: "safe-follow-up-queues",
        title: "Follow-ups no longer disappear into stale queues",
        description:
          "A thread that looks busy but has no real active turn keeps the composer available instead of accepting a message that cannot be dispatched.",
        details:
          "Queue draining now requires a queueable live turn, the transcript keeps the newest answer open while terminal state converges, and visible stop failures are reported immediately. These safeguards keep the conversation usable while server-side recovery repairs stale session state.",
      },
      {
        id: "visible-thread-rehydration",
        title: "Open tasks stay present during refreshes",
        description:
          "Visible task details are retained and re-requested across overlapping snapshot, subscription, and eviction work instead of briefly rendering as an empty conversation.",
        details:
          "Thread-detail retention now understands what is on screen, re-arms refreshes that race an in-flight snapshot, and normalizes projections more defensively. Cleanup also preserves archived tasks, newly forked or handed-off tasks, and soft-deleted history without proven manual-delete provenance.",
      },
    ],
  },
  "0.6.2": {
    date: "Jul 27",
    features: [
      {
        id: "universal-live-tool-activity",
        title: "Every agent's live tool work is visible",
        description:
          "Follow tools as they start, update, and finish across supported providers, with consistent labels and details directly in the transcript.",
        details:
          "Qooqi now normalizes live and settled tool activity into one presentation model, preserves expandable tool details and interactions, and reconciles terminal states without leaving duplicate or permanently running work rows behind.",
      },
      {
        id: "reliable-live-recovery",
        title: "Live tasks recover after reconnects",
        description:
          "Provider status, active turns, and thread details converge back to the server's real state after dropped connections or delayed events.",
        details:
          "Reconnect refreshes preserve useful status while new data arrives, stale live projections are fenced and repaired, settled turns stop polling, and thread-detail ownership is reconciled across lease, snapshot, and subscription races.",
      },
      {
        id: "follow-up-dispatch-mode",
        title: "Choose whether follow-ups queue or steer",
        description:
          "Set new messages sent during active work to wait their turn or steer the current agent immediately.",
        details:
          "The new conversation setting is searchable in Settings and is applied consistently by the composer while a task is running, with Queue as the predictable default and Steer available for more interactive workflows.",
      },
      {
        id: "recover-blocked-threads",
        title: "Blocked threads can be recovered",
        description:
          "When an uncertain provider delivery quarantines a thread, the error banner now offers a safe Unblock thread action.",
        details:
          "Qooqi abandons ambiguous blockers oldest-first, then replays only the skipped turn starts. This restores the conversation without risking a duplicate resend of the command whose delivery could not be proven.",
      },
      {
        id: "automation-and-desktop-resilience",
        title: "Automations and desktop recovery are tougher",
        description:
          "Dedicated automation runs, clearer completion policies, and bounded desktop crash recovery make unattended work more dependable.",
        details:
          "Automation self-cancellation is explicitly authorized, run state and completion policies persist more reliably, renderer crashes use bounded reload recovery with actionable prompts, and process supervision, executable lookup, terminal wrappers, worktrees, and Git status broadcasting handle failure boundaries more carefully.",
      },
      {
        id: "faster-startup-and-diffs",
        title: "Startup and large diffs do less work",
        description:
          "Qooqi loads expensive provider and diff machinery only when needed and computes working-tree statistics without transferring full patches.",
        details:
          "Shell environment probes and orchestration startup state are reused, route chunks are preloaded selectively, supervised process scans are throttled, and React Compiler coverage protects chat, picker, hook, and UI hot paths.",
      },
      {
        id: "storage-and-artifact-safety",
        title: "Local state stays safer",
        description:
          "Exclusive SQLite locking and stricter migration-artifact cleanup reduce the chance of competing writers or abandoned update files.",
        details:
          "Database access now proves exclusive ownership, migration backups and resumable artifacts receive broader retention and reclamation coverage, and orphan cleanup stays bounded to verified Qooqi-owned paths.",
      },
      {
        id: "custom-void-space",
        title: "Make the Void space your own",
        description:
          "Rename Void and choose its icon so unassigned projects fit the way you organize your workspace.",
        details:
          "The custom presentation is stored locally and appears consistently in the sidebar, Space switcher, project pickers, and creation flows, with validation and a one-step reset to the default.",
      },
      {
        id: "readability-and-interface-polish",
        title: "Small details are calmer and clearer",
        description:
          "Completion notifications retain useful Markdown context, command menus explain loading and empty states, and Settings are organized around user intent.",
        details:
          "This release also standardizes settings cards and elevated hover surfaces, simplifies subagent transcript rows, preserves the landing project color, keeps Ctrl-minus zoom working on Windows and browser guests, improves diff and composer hot paths, and makes fenced code, references, nested Markdown, and technical completion summaries safer and easier to read.",
      },
    ],
  },
  "0.6.1": {
    date: "Jul 25",
    features: [
      {
        id: "database-recovery",
        title: "Updates recover safely from interrupted migrations",
        description:
          "Qooqi now detects and repairs the database state that could leave some 0.6.0 installations stuck during startup.",
        details:
          "Migration lineage is validated before launch, recovery uses verified backups and resumable markers, and the desktop supervisor distinguishes recoverable migration failures from ordinary backend exits. The recovery path is covered on macOS, Linux, and Windows, including Windows-specific process and filesystem behavior.",
      },
      {
        id: "simpler-project-navigation",
        title: "Projects are easier to enter and switch",
        description:
          "Start from the project you want directly in the new-task heading, with fewer intermediate workspace screens and steadier navigation state.",
        details:
          "The project name in the empty-chat heading is now a picker trigger, Space navigation is normalized through one shared path, and Studio workspace metadata is repaired during migration so restored tasks open in the right place.",
      },
      {
        id: "reliable-diffs-and-git",
        title: "Diff and Git tools stay in sync",
        description:
          "Switch diff views, refresh repository state, and copy large virtualized changes without stale controls or missing content.",
        details:
          "The diff toolbar now derives its mode and selection consistently, Select All copies the complete virtualized diff, Git status refreshes after actions, and branch controls handle repository and worktree state more predictably.",
      },
      {
        id: "steadier-agent-sessions",
        title: "Agent sessions settle and recover more cleanly",
        description:
          "Claude, OpenCode, Pi, Codex, and other providers keep their model choices, runtime state, and shutdown boundaries aligned through reconnects and failures.",
        details:
          "This release fixes Pi model discovery against the current runtime SDK, ignores stale OpenCode plan agents, hardens Claude resume and permission handling, preserves WebSocket requests across reconnect boundaries, and proves process-tree teardown before replacing desktop or provider backends.",
      },
      {
        id: "clearer-live-status",
        title: "Live work is easier to read",
        description:
          "Automation rows show state-specific icons, task hydration is calmer, and active conversations avoid unnecessary projection and subscription churn.",
        details:
          "Automation status now distinguishes running, attention, failure, and settled states at a glance. Store projection, thread-detail retention, terminal cleanup, and sidebar updates were tightened so busy workspaces remain responsive and predictable.",
      },
    ],
  },
  "0.6.0": {
    date: "Jul 24",
    features: [
      {
        id: "external-qooqi-mcp",
        title: "Bring Qooqi to any MCP-capable agent",
        description:
          "Connect Codex, Claude Code, Claude Desktop, or another local MCP app, then let it discover your Qooqi workspace, launch isolated tasks, wait for results, and bring the answer back.",
        details:
          "Settings → Integrations now provides a copy-ready guided prompt for agentic clients, manual JSON configuration for Claude Desktop and other non-agentic clients, resumable pairing, all-or-selected project access, provider and model discovery, connection status, and immediate revocation. Connections expire, are rate-limited and capability-scoped, and default new work to managed worktrees with approval-required execution; local-checkout, full-access, and project-wide task reading stay behind explicit advanced permissions.",
      },
      {
        id: "built-in-qooqi-mcp",
        title: "Qooqi's agents can now operate Qooqi",
        description:
          "Every supported agent running inside Qooqi receives built-in tools to understand the app, delegate work, coordinate parallel tasks, inspect failures, and manage automations.",
        details:
          "The new Qooqi Agent Gateway can list and read projects and tasks, create one task or an exact multi-agent batch across providers and models, wait for every result, continue or interrupt work, rename or archive tasks, inspect runtime diagnostics, and manage automation lifecycles. Thread-bound authority, privilege caps, idempotent creation, isolated worktrees, and restart recovery keep delegated work visible and contained.",
      },
      {
        id: "project-spaces",
        title: "Organize projects into Spaces",
        description:
          "Create named, icon-based Spaces for the parts of your work that belong together, while unassigned projects remain easy to find in Void.",
        details:
          "Spaces support persisted ordering, project assignment, drag-and-drop movement, bulk moves, activity indicators, inline creation while adding a project, and numbered keyboard shortcuts for direct switching.",
      },
      {
        id: "automation-collaborators",
        title: "Automations become long-running collaborators",
        description:
          "Ask an agent to suggest or create scheduled and heartbeat automations with memory, limits, notifications, and clear review states.",
        details:
          "Automations now support standalone and heartbeat modes, persistent memory, cooldowns, maximum runs, notification and completion policies, pause and resume, proposal review, run reconciliation after interruptions, and richer list rows for unread results, failures, approvals, and changes that need attention.",
      },
      {
        id: "claude-subagents-workflows",
        title: "Claude subagents and workflows are first-class",
        description:
          "Follow Claude's native subagents and dynamic workflows as real Qooqi work, with live status, phases, tools, usage, steering, and background controls.",
        details:
          "Child tasks are navigable and independently visible, workflow cards show every phase and agent by default, model and effort stay live, and pause, resume, stop, foreground, and background actions remain synchronized through late events and provider restarts.",
      },
      {
        id: "cross-task-context",
        title: "Bring another task into the conversation",
        description:
          "Mention an existing Qooqi task from the composer to give the current agent the right recent context without copying a transcript by hand.",
        details:
          "Cross-task mentions include bounded recent conversation context together with the source project and provider identity, and disambiguate tasks that share the same title.",
      },
      {
        id: "faster-agent-work",
        title: "New work starts faster and streams lighter",
        description:
          "New chats paint sooner, model choices arrive earlier, and active turns spend less time on repeated setup, storage, and rendering work.",
        details:
          "Qooqi prefetches provider models before the composer opens, avoids a redundant first-turn Claude permission wait, prepares Codex overlays without blocking, parallelizes independent turn-start I/O, reduces streaming SQL work, and expands React Compiler coverage across the web app.",
      },
      {
        id: "provider-reliability",
        title: "Provider sessions stay truer to their capabilities",
        description:
          "Claude, Codex, Cursor, Droid, Grok, OpenCode, Kilo, Pi, and Antigravity receive a broad round of model, permission, resume, child-event, and completion fixes.",
        details:
          "Highlights include Fable 5 and Opus 4.8 in Pi, namespaced Cursor and Grok model support, accurate Claude context windows, official ACP SDK handling, app-owned OpenCode review commands, isolated Codex child events, safer provider updates, preserved blank PATH defaults, and an Antigravity hook that no longer launches Qooqi unexpectedly.",
      },
      {
        id: "desktop-runtime-hardening",
        title: "Desktop and browser lifecycles recover cleanly",
        description:
          "Browser control, Windows shutdown, managed worktrees, durable secrets, thread deletion, and macOS release finalization now fail and recover more predictably.",
        details:
          "The desktop browser bridge restores discovery, ownership, teardown, and reconnect behavior; Windows waits for the backend to stop; interrupted worktree cleanup resumes safely; deleted work cannot resurrect queued turns; credential writes survive interruption; and universal macOS releases preserve the correct update metadata.",
      },
      {
        id: "workspace-polish",
        title: "Hundreds of small edges feel calmer",
        description:
          "Sharper Markdown hierarchy, steadier pickers, better composer spacing, smarter sidebar priority, clearer Studio Git controls, and new shortcuts make daily work easier to scan.",
        details:
          "This release also adds Commit and Push from the active task, configurable AppSnap shortcuts, a folder opener in Studio, a slimmer running indicator, reliable Cmd+K search on macOS, fixed PR review counts, safer file-icon lookup, cleaner stacked composer panels, and a global new-task flow that uses the latest project state.",
      },
    ],
  },
} satisfies Record<string, Omit<ChangelogEntry, "version">>;
