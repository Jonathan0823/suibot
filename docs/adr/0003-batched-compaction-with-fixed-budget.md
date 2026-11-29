# Conversations use one global budget with batched Compaction, and compacted Turns are discarded

A Conversation's Context Window is one global token budget for the Summary plus recent Turns, not a per-provider size. Provider fallback can switch models in the middle of a Conversation, so the context has to fit the smallest enabled model. The budget is 60% of that model's context size (the rest is left for the system instruction, Tools and the reply), capped at a ceiling (default 32k) so a very large window does not make every reply expensive. When a size is unknown, a configured fallback (default 8k) applies, or less if a known model is smaller. Between Compactions, Turns are only ever added to the end. Compaction starts at about 80% of the budget and folds the oldest Turns into an LLM-written Summary until about 40% is left. This happens in batches rather than as a sliding window, so the start of each request stays the same across many turns and provider prompt caches keep hitting. The cost is one summary call per batch. Turns folded into the Summary are deleted, not archived: no feature needs the full transcript, and keeping one would mean storing members' chat logs indefinitely.

## Consequences

- The budget can shrink between replies. A Conversation already over it is compacted before generating, because the oversized request could fail and Compaction otherwise runs only after a successful reply.

- Never put anything that changes per request (such as the current time) in the system instruction, and never rewrite a stored Turn. Either one breaks the cached prefix.
- Anything a Summary leaves out is lost for good. If the summary call fails and the Conversation reaches 100% of the budget, the oldest Turns are dropped without being summarized.
- Tool calls and their results live only inside one reply and are not stored as Turns.
