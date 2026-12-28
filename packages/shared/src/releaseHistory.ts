import { releaseHistoryArchiveRecent } from "./releaseHistoryArchiveRecent";
import { releaseHistoryArchiveMid } from "./releaseHistoryArchiveMid";
import { releaseHistoryArchiveEarly } from "./releaseHistoryArchiveEarly";

export interface ChangelogFeature {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly image?: string;
  readonly imageAlt?: string;
  readonly details?: string;
}

export interface ChangelogEntry {
  readonly version: string;
  readonly date: string;
  readonly features: readonly ChangelogFeature[];
  readonly heroImage?: string;
  readonly heroImageAlt?: string;
}

const archive = {
  ...releaseHistoryArchiveRecent,
  ...releaseHistoryArchiveMid,
  ...releaseHistoryArchiveEarly,
} satisfies Record<string, Omit<ChangelogEntry, "version">>;

export function archivedRelease(version: keyof typeof archive): ChangelogEntry {
  return { version, ...archive[version] };
}

const highlights = {
  "cursor-launch-fallbacks": {
    title: "Cursor launch fallback is much sturdier",
    description:
      "Qooqi now finds Cursor agent commands across more install layouts, including bundled sibling shims and legacy shim locations, while rejecting unsafe fallbacks.",
    details:
      "Cursor ACP command discovery now resolves safer CLI paths, honors bundled sibling launchers, preserves legacy shim coverage, and avoids falling back to paths that do not match the expected Cursor agent shape.",
  },
  "muxy-open-in": {
    title: "Muxy can open from Qooqi",
    description:
      "Open-in support now recognizes Muxy, so editor/open buttons can hand files to the right desktop target when Muxy is part of your workflow.",
    details:
      "Editor metadata, open-route handling, and focused coverage were extended so Muxy is treated as a supported external app alongside the existing editor launch targets.",
  },
  "live-message-trail": {
    title: "Live chats leave a clearer message trail",
    description:
      "Active replies now expose a calmer live trail through the transcript, making long-running turns easier to follow while new work arrives.",
    details:
      "The transcript gained MessageTrail rendering, shared message-trail logic, browser coverage, and timeline integration so live assistant activity can stay visible without fighting the normal message rows.",
  },
  "clipboard-image-sharing": {
    title: "Image sharing works better on desktop",
    description:
      "Share cards and exported profile visuals can now use the desktop clipboard image path, making it easier to paste polished snapshots elsewhere.",
    details:
      "The web share-card export path now cooperates with desktop clipboard IPC, including preload contracts and browser-side helpers for copying generated image blobs.",
  },
  "claude-credential-keepalive": {
    title: "Claude credentials stay fresh longer",
    description:
      "Qooqi refreshes Claude credential freshness on macOS so long sessions are less likely to hit the familiar stale-token sign-in failure.",
    details:
      "A Claude credential keepalive helper, adapter integration, and focused tests now keep the OAuth token file active enough to avoid the roughly eight-hour stale credential path.",
  },
  "tool-call-details": {
    title: "Tool calls are easier to inspect",
    description:
      "Transcript tool calls now expose clearer detail dialogs for shell commands, patches, file changes, and tool output, so review-heavy chats are easier to audit.",
    details:
      "Qooqi now formats tool command transcripts, normalizes patch/change output, labels more tool kinds consistently, preserves structured work metadata through the timeline, and adds focused coverage for tool-call labels and formatting.",
  },
  "transcript-flow": {
    title: "Long chats stay calmer while work is running",
    description:
      "Transcript grouping and scroll behavior were refined so live assistant text, collapsed work rows, sidechat panes, and tool-only activity behave more predictably.",
    details:
      "This release tightens message timeline derivation, keeps real assistant text separate from tool/work rows, improves collapsed-turn signatures, preserves assistant selection actions, and adds focused tests for timeline rows and ChatView state.",
  },
  "multi-pane-navigation": {
    title: "Multi-pane work is quicker to navigate",
    description:
      "Recent views, split chats, pinned threads, hover cards, and project sidebar actions received a round of smaller navigation polish.",
    details:
      "Recent view switching, sidebar hover-card anchors, thread/project hover content, pin toggles, chat header actions, project shortcut targets, and split/sidechat affordances now share more predictable state and keyboard routing.",
  },
  keybindings: {
    title: "Keyboard shortcuts got stricter",
    description:
      "Shortcut defaults and migrations are now safer, with better handling for chat creation, terminal actions, navigation, and stale keybinding rows.",
    details:
      "Server and web keybinding logic now validates persisted bindings more carefully, avoids carrying conflicting defaults forward, improves new-chat/new-terminal command resolution, and has expanded regression coverage.",
  },
  "automation-approval-safety": {
    title: "Automation setup asks for the right approval",
    description:
      "Automation creation and updates now separate setup prompts, update-only flows, approval fallbacks, and risk acknowledgement more carefully.",
    details:
      "This release hardens conversational automation setup, preserves update-only approval paths, restores the approval fallback, strips carried setup filler from prompts, and keeps the risk acknowledgement gate attached to dispatch.",
  },
  "desktop-update-hardening": {
    title: "Desktop updates and startup are quieter",
    description:
      "The desktop shell now suppresses noisy Node warnings in more places and hardens electron-updater command handling on Windows.",
    details:
      "Desktop startup applies safer warning handling, voice transcription edge cases were tightened, and electron updater command construction now has dedicated security coverage around Windows process spawning.",
  },
  "icons-and-ui-polish": {
    title: "The interface has more useful visual signals",
    description:
      "Provider icons, central icon assets, model pickers, composer controls, automation banners, Kanban cards, preview cards, and tooltips were cleaned up in small but visible ways.",
    details:
      "Qooqi now ships a curated central-icons set, improves provider/model picker presentation, refines composer picker and automation banners, adds better project/thread hover details, and keeps repeated UI surfaces closer to the same visual language.",
  },
  "transcript-turn-stability": {
    title: "Transcript turns collapse more reliably",
    description:
      "Long-running assistant work, collapsed turn rows, and transcript tail-follow behavior are steadier during active output and after reconnects.",
    details:
      "The timeline now falls back to the latest turn when visible turn ids are empty, fixes collapsed-turn and tail-jitter edge cases, and keeps scroll-follow logic scoped to real transcript messages instead of tool-only churn.",
  },
  "browser-and-copy-flow": {
    title: "Browser sessions and copy links feel smoother",
    description:
      "In-app browser sessions recover better, and copy-link flows now have cleaner behavior when moving between browser and chat contexts.",
    details:
      "Browser session handling, copy-link actions, local image preview state, and shared error-card behavior were tightened so browsing, previewing, and moving references into prompts produce fewer stale or duplicated states.",
  },
  "settings-and-density": {
    title: "Settings open faster and density is easier to tune",
    description:
      "Settings navigation, sidebar search, and UI density controls picked up polish so repeated configuration work feels lighter.",
    details:
      "Settings page open avoids extra streaming-tick re-renders, sidebar search deep links can jump directly to matching settings, UI density follow-ups refine sidebar and composer spacing, and shared project menus replace older bespoke editor picker code.",
  },
  "editor-and-kanban-polish": {
    title: "Editor and kanban workflows are cleaner",
    description:
      "Editor mode feedback, project picker reuse, kanban composer menus, and image preview handling all received focused follow-ups.",
    details:
      "This release fixes editor-mode production feedback, shares project menu picker behavior, splits kanban composer menu discovery from editor logic, and consolidates local image preview state across chat and editor views.",
  },
  "claude-fable-5": {
    title: "Claude Fable 5 available to Claude and Cursor",
    description:
      "Claude Fable 5 now appears across the Claude and Cursor model paths, so you can pick the new model without hand-editing provider settings.",
    details:
      "The shared model contract, Cursor variant list, keybinding metadata, provider discovery invalidation, and model-picker coverage were updated so Claude and Cursor stay in sync when new supported models land.",
  },
  "cursor-acp-discovery": {
    title: "Cursor model discovery is smarter",
    description:
      "Cursor-backed sessions now discover ACP model support more reliably, refresh stale model lists, and recover better when the provider reports partial or invalid state.",
    details:
      "Cursor ACP support now has stronger parsing, refresh, health, and adapter handling, with tests for discovery fallbacks, stale cache invalidation, and provider health behavior.",
  },
  "composer-picker-polish": {
    title: "Composer controls are easier to scan",
    description:
      "Model and options pickers are split more cleanly, empty threads keep the focused picker layout, and stacked composer panels have steadier sizing.",
    details:
      "The composer stack now uses shared panel content and sizing helpers, refreshed trait-picker behavior, tighter queued/live-change headers, and extra browser/unit coverage for compact controls and panel styles.",
  },
  "windows-titlebar-and-packaging": {
    title: "Desktop chrome and installers got sturdier",
    description:
      "Windows desktop builds now use a more reliable custom titlebar path, and Linux download metadata matches the current AppImage asset naming.",
    details:
      "The desktop app gained centralized Windows caption controls, top-bar gutter handling, preload IPC support, font-family cleanup, and backend Node option tests, while the marketing download page now points at the `-x64` AppImage naming used by current releases.",
  },
  "stream-recovery-and-memory": {
    title: "Long-running sessions recover under pressure",
    description:
      "Backend memory diagnostics, WebSocket backpressure handling, and live stream recovery were tightened so heavy sessions stay predictable.",
    details:
      "This release adds memory diagnostics, stream backpressure guards, buffered provider-runtime ingestion coverage, and Codex app-server recovery fixes to keep partial streams and reconnects from leaving the UI stale.",
  },
  "message-and-sidebar-fixes": {
    title: "Small UI fixes landed across chat and navigation",
    description:
      "Plugin mention icons stay correct after sending, sidebars and search palettes have sharper state, and chat/task rows picked up focused polish.",
    details:
      "Mention-chip icon logic, composer mention parsing, sidebar route metadata, search palette tests, active task cards, right-dock layout, root route chrome, and settings navigation all received focused fixes.",
  },
  "workspace-pinning-depth": {
    title: "Important work can stay pinned",
    description:
      "Projects, threads, and specific transcript messages can now be pinned so the context you keep returning to stays close at hand across sessions.",
    details:
      "Pin state is now projected through the orchestration model, stored in dedicated persistence columns, reconciled for older databases, and shared with focused client stores so sidebar ordering, project rows, and thread detail all agree after reloads.",
  },
  "environment-memory": {
    title: "Thread context has a memory shelf",
    description:
      "The environment panel now carries pinned messages and editable notes, giving long-running chats a durable place for decisions, constraints, and useful references.",
    details:
      "Pinned message actions round-trip through server commands and snapshots, while thread notes autosave through the same projected thread detail path. This keeps the side panel useful without turning the transcript itself into a scratchpad.",
  },
  "composer-mentions-drafts": {
    title: "Composer references behave better",
    description:
      "Mention chips, draft restoration, queued composer headers, picker sizing, and empty-chat controls were cleaned up so references stay readable while you build prompts.",
    details:
      "Mention parsing now has shared helpers and tests, composer drafts keep stronger thread/project references, and compact controls use consistent iconography across the empty state and active chat surface.",
  },
  "resumable-desktop-updates": {
    title: "Desktop updates can resume",
    description:
      "The desktop updater now has resumable download infrastructure with coverage for partial files, retries, checksum-style state, and release browser test fixes.",
    details:
      "The update downloader writes through a dedicated resumable path, validates persisted metadata, handles interrupted ranges, and is tested separately from the Electron main process wiring so future updater changes have a sturdier base.",
  },
  "git-action-guardrails": {
    title: "Git actions know when pull is available",
    description:
      "Git action controls now surface pull availability more accurately and avoid offering branch actions that cannot safely run for the current repository state.",
    details:
      "The Git core contract, broadcaster, React query helpers, and UI control logic now carry pull availability together, so action buttons line up with upstream/behind checks instead of guessing locally in the component.",
  },
  "claude-terminal-reliability": {
    title: "Runtime failures are easier to survive",
    description:
      "External Claude shutdowns, terminal cleanup, websocket RPC errors, and provider session recovery picked up extra guards for reconnects and interrupted work.",
    details:
      "Claude SIGTERM from outside Qooqi is treated as a benign suspend path, terminal process cleanup has stronger tests, and websocket RPC failure handling is less likely to leave the UI believing a request is still in flight.",
  },
  "migration-and-release-hardening": {
    title: "Migrations and release checks got sharper",
    description:
      "Pinned-state migrations, snapshot projection tests, browser release tests, shortcut tests, and shared pinning logic were expanded to keep this deeper state model predictable.",
    details:
      "New migrations cover pinned messages, thread notes, and project pins; legacy pinned-thread reconciliation was tightened; and the release suite now exercises the new state through contracts, server projection, shared helpers, and web UI logic.",
  },
  "opencode-provider-depth": {
    title: "OpenCode support is much deeper",
    description:
      "OpenCode startup, model discovery, command discovery, server connection options, and experimental WebSocket mode now flow through the same settings and runtime paths as the rest of Qooqi.",
  },
  "opencode-command-discovery-settings": {
    title: "Slash commands respect your OpenCode setup",
    description:
      "Composer slash-command discovery now uses the configured OpenCode binary, server URL, password state, and WebSocket mode, so command lists match the runtime you actually selected.",
  },
  "desktop-update-recovery": {
    title: "Desktop updates are harder to get stuck",
    description:
      "The updater now caches GitHub release metadata, preserves actionable update state across transient failures, detects stalled downloads, and clears stale same-version update payloads more deliberately.",
  },
  "chat-chrome-refresh": {
    title: "The chat surface feels tighter",
    description:
      "Composer padding, button spacing, picker sizing, panel headers, banners, dock surfaces, and chat chrome were tuned so the main workspace reads cleaner without losing controls.",
  },
  "desktop-window-polish": {
    title: "Desktop chrome fits the OS better",
    description:
      "macOS traffic-light spacing, sidebar seams, Electron card borders, motion, and titlebar controls were refined so the app frame feels more native on desktop.",
  },
  "markdown-and-transcript-performance": {
    title: "Large chats do less unnecessary work",
    description:
      "Markdown parsing is deferred more carefully, pending-interaction state is derived in one place, and transcript/session rendering avoids extra churn during busy or long-running chats.",
  },
  "settings-back-navigation": {
    title: "Settings back navigation lands in the right place",
    description:
      "The Settings sidebar back button now restores the last valid chat route, falls back to the newest live thread when needed, and drops stale split-view routes before navigating.",
  },
  "legacy-database-repairs": {
    title: "Imported legacy databases recover missing columns",
    description:
      "Fresh repair migrations reconcile older imported migration trackers that skipped Qooqi's sidechat-source or pinned-thread columns, preventing startup crashes in those upgraded histories.",
  },
  "opencode-visual-polish": {
    title: "OpenCode looks better in dark mode",
    description:
      "The OpenCode provider icon now switches to a clearer reversed asset in dark mode, with sidebar and provider picker styling adjusted around it.",
  },
  "settings-surface-cleanup": {
    title: "Settings are easier to scan",
    description:
      "Repeated boolean settings were consolidated into a shared row pattern, provider install rows got cleaner reset behavior, and OpenCode-specific controls sit with the rest of provider tools.",
  },
  "desktop-platform-polish": {
    title: "Desktop startup feels more native",
    description:
      "Windows now hydrates the desktop environment from the registry so provider CLIs are found reliably, macOS keeps Liquid Glass styling only where it belongs, and older Macs get a rounded dock icon without breaking Tahoe.",
  },
  "dock-state-recovery": {
    title: "Right dock and saved UI state are sturdier",
    description:
      "Recovered browser, dock, sidechat, split-view, and panel state is now validated before use, preventing stale or corrupted localStorage from crashing the workspace.",
  },
  "composer-picker-refresh": {
    title: "Composer pickers are cleaner",
    description:
      "The traits picker and shared menu styling were refreshed with a tighter layout, clearer selection states, and a calmer feel across model and composer controls.",
  },
  "provider-runtime-fixes": {
    title: "Provider runtime noise is reduced",
    description:
      "Claude thinking-token telemetry no longer floods the timeline, provider task warnings are deduplicated more carefully, and Codex home overlays avoid stale SQLite sidecar files during startup.",
  },
  "daily-polish": {
    title: "Small workflow details got sharper",
    description:
      "Context meter labels, edit actions, completion separators, Git controls, diff routing, desktop update retry state, and shortcut handling all picked up focused fixes for smoother day-to-day sessions.",
  },
  "attachment-previews-stay-visible": {
    title: "Image attachments stay visible after sending",
    description:
      "Persisted image previews now load through the same reliable byte-serving path as local generated images, fixing the brief preview flash followed by broken attachment thumbnails.",
  },
  "provider-ordering": {
    title: "Provider order is now yours to arrange",
    description:
      "The settings screen now lets you drag providers into the order that fits your workflow, and the composer, sidebar, search palette, and plugin surfaces follow the same custom ordering.",
  },
  "opencode-snapshot-cleanup": {
    title: "Cleaner OpenCode and Kilo transcript updates",
    description:
      "Synthetic snapshot progress is filtered more carefully, so restored or refreshed provider output avoids repeating internal progress text while keeping real assistant activity intact.",
  },
  "diff-header-totals": {
    title: "Diff totals are easier to trust at a glance",
    description:
      "The chat header now owns unified diff totals, keeping added and removed line counts consistent between the header and diff panel as content refreshes.",
  },
  "codex-generated-images": {
    title: "Codex image generation now renders in chat",
    description:
      "Generated images from Codex are captured as local artifacts, rendered inline in assistant messages, and include expand and download controls without dragging bulky base64 payloads through the transcript.",
  },
  "secure-local-image-route": {
    title: "Generated images use a safer local route",
    description:
      "Qooqi now serves generated files through a dedicated local-image endpoint with MIME checks, workspace-aware path resolution, and Codex generated_images allowlists for both the normal home and desktop overlay home.",
  },
  "provider-favorites": {
    title: "Provider favorites are quicker to manage",
    description:
      "The provider model picker gained native favorite toggles and cleaner context-menu separators, making large Codex, Cursor, and OpenCode model lists easier to shape around the models you actually use.",
  },
  "websocket-and-server-polish": {
    title: "Transport and server edges are steadier",
    description:
      "WebSocket HTTP URL helpers, lifecycle events, provider runtime ingestion, and chat-route plumbing were tightened so generated artifacts and cleanup events move through the app more predictably.",
  },
  "visible-browser-use-webview": {
    title: "Browser-use now drives the visible browser",
    description:
      "The desktop browser and browser-use tools now share the same visible webview, so automation, screenshots, navigation, and manual browsing stay in sync instead of racing separate hidden pages.",
  },
  "browser-panel-polish": {
    title: "The browser panel is steadier",
    description:
      "Browser resizing, overlay handling, tab controls, screenshot actions, and browser-use panel requests were tightened while keeping the browser from reopening by default.",
  },
  "plan-markdown-actions": {
    title: "Plans are easier to export",
    description:
      "Proposed plans now share one compact action set for copying markdown, saving into a `.plan` workspace folder, or exporting a markdown file through the desktop save dialog.",
  },
  "split-pane-maximize": {
    title: "Split panes expand predictably",
    description:
      "Expanding a chat pane now opens that selected chat as the single full-screen surface, closing the rest of the split layout.",
  },
  "git-branch-pr-flow": {
    title: "Git flows are smoother",
    description:
      "The Git menu now includes branch creation with Qooqi-style names, and PR creation can recover from GitHub duplicate-PR responses by reusing the existing open pull request.",
  },
  "runtime-idle-cleanup": {
    title: "Idle sessions clean up after themselves",
    description:
      "Provider runtimes and Codex discovery sessions now stop after idle periods, while active turns and pending approvals remain protected from premature shutdown.",
  },
  "assistant-stream-stability": {
    title: "Streaming output lands in the right message",
    description:
      "Assistant turn ingestion now prefers existing completed item IDs when possible, reducing placeholder duplication and keeping streamed assistant text attached to the intended message.",
  },
  "diff-copy-and-thread-details": {
    title: "Small workflow polish landed",
    description:
      "Diff views can copy the full patch directly, terminal-started chats get a clearer header icon, sidebar titles truncate more cleanly, and long transcripts cap normalized messages for lighter rendering.",
  },
  "assistant-selections-as-context": {
    title: "📎 Reuse assistant replies as attachments",
    description:
      "Select parts of an assistant response and send them back as structured context in your next prompt.",
  },
  "stronger-thread-continuity": {
    title: "🧵 Better thread continuity",
    description:
      "The app now remembers your last open thread, carries pull request context into draft threads, and keeps sidebar state more stable.",
  },
  "stability-and-update-polish": {
    title: "🩹 Smoother recovery and update checks",
    description:
      "Project creation recovery, foreground update checks, and a few rough edges around long messages and download state have been tightened up.",
  },
} satisfies Record<string, Omit<ChangelogFeature, "id">>;

export function archivedFeature(id: keyof typeof highlights): ChangelogFeature {
  return { id, ...highlights[id] };
}
