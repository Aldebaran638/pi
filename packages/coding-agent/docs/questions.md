# Question adapters

`CollaborationControls` accepts a required question handler as its third constructor argument. The handler receives plain data, so remote clients do not need to implement `ui.custom()` to answer `question.ask`.

```ts
import {
	CollaborationControls,
	type CollaborationUIContext,
	type QuestionHandler,
} from "@earendil-works/pi-coding-agent";

function createCollaboration(
	ui: CollaborationUIContext,
	onChanged: () => void,
	askQuestion: QuestionHandler,
) {
	return new CollaborationControls(ui, onChanged, askQuestion);
}
```

Replace existing two-argument constructor calls with this three-argument form. This is an adapter interface, not a WebSocket protocol. The host still installs the controller's actions and session hooks as before.

`CollaborationUIContext` needs only `select`, `editor`, `notify`, and `setStatus`. Status text contains no terminal escapes; `setStatus` receives an optional third argument (`"warning"` or `"muted"`) that a client can use for styling. No terminal theme initialization is required.

The handler receives a `QuestionRequest` and an optional `AbortSignal`:

```ts
{
	id: "stable-question-id",
	question: "What should ship?",
	options: [{ label: "UI", description: "Phone interface" }, { label: "API" }],
	multiSelect: true,
	canDefer: true,
	draft: { selectedOptions: [0], customAnswer: "", text: "Include tests" },
}
```

- `id` identifies the question in the session transcript and remains the same when reopening it.
- `options` is absent for an open question. Clients should support custom text alongside listed options.
- `multiSelect` and `canDefer` are always explicit booleans. Only background questions have `canDefer: true`.
- `draft` is absent initially and restored when reopening a deferred question. Its `selectedOptions` are **zero-based indices**. `customAnswer` is saved custom text; `text` is the current editor draft.

Resolve the handler with a `QuestionAnswer`:

```ts
// Single choice: option is one-based.
{ status: "answered", answer: "API", option: 2 }

// Multiple choices: options are one-based; answer includes all selected labels
// followed by custom text, separated by newlines.
{ status: "answered", answer: "UI\nAPI\nInclude tests", options: [1, 2], customAnswer: "Include tests" }

// Free text.
{ status: "answered", answer: "An open-ended answer" }

// Only allowed when canDefer is true.
{ status: "deferred", draft: { selectedOptions: [0], customAnswer: "", text: "Include tests" } }

{ status: "skipped" }
{ status: "cancelled" }
```

Clients validate incoming wire answers before resolving the handler. On dismissal, disconnect, or abort, resolve `{ status: "cancelled" }`; never resolve `undefined`. Honor the abort signal by closing the dialog and releasing listeners. Pi ignores an answer returned after that signal is aborted.

Foreground questions invoke the handler immediately and wait for its answer. Background questions first return a pending ID; `openQuestions()` uses the ordinary `ui.select()` to choose a pending question, then invokes the same handler. Background handlers currently receive no abort signal; the host must resolve them on disconnect or shutdown.

Pi continues to record asked, deferred, and resolved stages in the session JSONL. A deferred answer keeps the question pending and saves its draft; it does not create a completed answer or a model notification. On reattach, Pi restores pending questions and passes saved drafts to the handler. Answer delivery and model wake-up continue through the existing host hooks (`answers()`, `markAnswersDelivered()`, and the change callback); adapters should not append duplicate transcript entries or send their own answer notifications.
