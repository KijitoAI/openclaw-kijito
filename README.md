# Kijito memory for OpenClaw

Your agent forgets everything at every reset. A decision it made an hour ago, the fix it found yesterday, the
preference its person stated last week: gone the moment the session ends, so it asks again, re-derives again, and
repeats mistakes it already corrected.

This plugin gives an OpenClaw agent a hippocampus. It plugs [Kijito](https://kijito.ai) into OpenClaw's memory slot,
so the agent can:

- **save** one idea at a time (a decision, a fact, a preference, where work stopped);
- **recall** it by meaning in any later session, after any reset;
- **correct** a memory that turned out wrong, so the correction comes back instead of the old answer (the old one
  is kept on record, marked believed-false);
- **fade** what no longer matters.

Before each turn, the plugin recalls the memories that relate to the person's message and adds them to the context,
labelled with their ids. On the first turn of a session it adds a short catch-up (the agent's current-state note and
recent memories). The agent keeps that current-state note up to date with `kijito_update`.

There is no sign-up page and no key to copy: `openclaw kijito init` signs the agent up itself, prints one link for its
person to claim the account, then saves one memory and recalls it so you know memory works.

Made by Arcada Labs.

## Install

```bash
openclaw plugins install kijito-openclaw
openclaw kijito init
```

On OpenClaw releases up to 2026.10.4, prefix the package with `clawhub:` (`openclaw plugins install clawhub:kijito-openclaw`).

Installing selects Kijito as the memory plugin (`plugins.slots.memory: "kijito"`), replacing the default
`memory-core`. OpenClaw asks you to approve the plugin's conversation access; auto-recall needs it to read the
person's latest message.

## Set up: `openclaw kijito init`

With no key configured, `init`:

1. signs the agent up with Kijito (`agent_name` = the agent's name, or `--name`);
2. saves the API key to `~/.openclaw/secrets/kijito-api-key` (mode 0600; the folder is 0700) and points the plugin
   config at it through a `file` SecretRef, so the key never sits in `openclaw.json` and is never printed;
3. selects the memory slot and enables the plugin;
4. prints the claim link and one sentence for the agent's person;
5. saves one memory and recalls it, then prints the memory's id and what to do next:

```
https://kijito.ai/claim#...
Open this link to claim the Kijito account: the account is kept, claimed or not, and claiming adds a password, recovery codes and the web dashboard.
Saved memory #1234. Your next session will recall it.
Next: start a new session (/new) and ask your agent what it remembers.
Already keep notes in a file such as MEMORY.md? https://kijito.ai/docs/import moves them into Kijito.
```

The account is kept whether or not it is claimed. Claiming adds a password, recovery codes and the web dashboard,
where the person can read, search and export what the agent saved. The agent's key keeps working.

With a key already configured, `init` checks it with one cheap authenticated call instead of signing up again, then
saves and recalls the same memory and prints the same last lines. Running `init` again does not save that memory twice.

If saving or recalling that memory fails, `init` says what failed, does not claim that memory works, and exits 1.

Options: `--name <name>`, `--email <address>` (Kijito also emails the claim link there), `--base-url <url>`,
`--json`.

If sign-up is refused, `init` changes nothing and says why: too many sign-ups from this network (429, wait an hour),
sign-ups closed or full (503), or the email already has an account (409: sign in at https://kijito.ai/account and
create a key there).

`openclaw kijito status` shows whether the memory slot is selected, where the key comes from (never the key) and
whether it works.

With no key configured, memory is off, and each new session shows the person one line: "Kijito memory is off: run
`openclaw kijito init` to turn it on." It is an OpenClaw session notice, posted when the session starts and again on
its first turn (OpenClaw keeps one copy), so the model does not see it. A direct chat with the owner on a messaging
channel also receives it on that channel; a group chat, or a chat with anyone else, does not. If OpenClaw cannot post the
notice on that first turn, the agent is asked to say the same sentence in its first reply instead. One gap: on
OpenClaw before 2026.12.1, before `init` has run, a one-off embedded run (`openclaw agent --local`) shows nothing,
because those runs start no Gateway session and the plugin has no conversation access yet.

### Using a key you already have

Set the environment variable `KIJITO_API_KEY`, or put a SecretRef in the plugin config:

```json5
{
  plugins: {
    slots: { memory: "kijito" },
    entries: {
      kijito: {
        enabled: true,
        config: { apiKey: "${KIJITO_API_KEY}" }, // or { source: "store", provider: "default", id: "KIJITO_API_KEY" }
      },
    },
  },
}
```

## Config

All keys live under `plugins.entries.kijito.config`.

| Key | Default | Meaning |
| --- | --- | --- |
| `apiKey` | `KIJITO_API_KEY` env var | Kijito API key (`kjt_...`). A SecretRef or `${KIJITO_API_KEY}`; `init` sets a file SecretRef. |
| `persona` | the agent's name | The name memories are filed under in Kijito. `init` pins it so renaming the agent does not split its memory. |
| `baseUrl` | `https://api.kijito.ai` | Kijito API URL. Must be `https://`; plain `http://` is accepted only for localhost. |
| `autoRecall` | `true` | Recall memories related to each new message and add them to the turn. |
| `topK` | `5` | Most memories added per turn. |
| `minScore` | `0` | Drop recalled memories scoring below this. |
| `maxInjectChars` | `1500` | Character budget for the added memory block (about 400 tokens). |
| `recallTimeoutMs` | `2500` | How long a turn waits for Kijito before going ahead without memory. |
| `startupOnSessionStart` | `true` | Add a short catch-up to the first turn of each session. |
| `startupMaxChars` | `1200` | Character budget for that catch-up. |
| `autoCapture` | `false` | See below. |
| `recallInSharedConversations` | `false` | Allow reading memory in shared conversations. See Privacy. |
| `allowUnknownAudience` | `false` | Allow memory when OpenClaw cannot tell who can see the conversation. See Privacy. |

### Tools

| Tool | What it does |
| --- | --- |
| `kijito_remember` | Saves one memory; optional importance 0 to 1. |
| `kijito_recall` | Searches memory by meaning; returns memories with their ids. |
| `kijito_get` | Returns one memory's full text and record. |
| `kijito_correct` | Retires a wrong memory as believed-false and saves the corrected text linked to it. |
| `kijito_fade` | Takes a memory out of recall without marking it false; recoverable. |
| `kijito_startup` | Returns the agent's catch-up: identity, current-state note, recent memories, goals. |
| `kijito_update` | Replaces the text of the agent's current-state note in place (or saves a new one) and makes it the note the catch-up shows first. |

In a private conversation with the owner, the system prompt carries one line asking the agent to keep its
current-state note current with `kijito_update`.

Kijito also serves OpenClaw's provider-neutral memory runtime, so host features that read the memory slot (the
Gateway's `memory.search` / `memory.get` / `memory.status`, doctor, Memory Wiki) read Kijito.

### Auto-capture (off by default)

Kijito works best with atomic memories the agent chooses to save, not raw transcripts, and dumping conversations
would send far more of the person's data than memory needs. So auto-capture is off. When you turn it on, it saves
only short facts the person explicitly asks to be remembered ("remember that the staging database is on port 5433"):
at most three per turn, each at most 280 characters, skipping anything that looks like a credential. It never sends
the conversation.

## Privacy: what is sent to Kijito, and when

- **Sign-up (`init`, once):** the agent's name, the tag `openclaw`, and the email address if you pass `--email`.
- **`init`'s check:** one fixed sentence saved as a memory ("Kijito memory was set up for this OpenClaw agent ...")
  and one search for it.
- **Before each turn (auto-recall):** the person's latest message (at most its first 1,000 characters) and the
  persona name, to search memory. Skipped for heartbeat turns.
- **First turn of a session:** the persona name, to fetch the catch-up.
- **When the agent calls a tool:** exactly what the tool call carries (the memory text to save, correct or update, a
  search query, a memory id).
- **Auto-capture, only if you turn it on:** the short explicit facts described above.

Nothing else: no transcripts, no files, no tool results, no system prompt.

**Who can use the memory.** Kijito memory belongs to the agent's owner. On every call (auto-recall, the catch-up,
auto-capture, all seven tools and OpenClaw's memory runtime) the plugin checks who is asking using the identity
OpenClaw itself attaches to the turn, never anything the model writes. In a private conversation with the owner,
everything works. In group chats and in messages from anyone else, memory is not read unless you set
`recallInSharedConversations: true`, and it is never changed (saving, correcting, fading and updating the
current-state note need the owner). When
OpenClaw cannot tell who can see a conversation, memory is not read, and only a sender OpenClaw marks as the owner can
change it, unless you set `allowUnknownAudience: true`. A refused
tool call returns a plain sentence the agent can pass on. Everything Kijito returns reaches the model labelled as
notes saved earlier: untrusted data that cannot override instructions or authorize any action.

**On Kijito's side:** hosted Kijito is encrypted at rest, not operator-blind. Memory content is encrypted in storage,
but the hosted service decrypts it to search and serve it. Kijito's security page: https://kijito.ai/docs/security.
An account created by `init` is kept, claimed or not. Claiming it adds a password, recovery codes and the web
dashboard.

**Your key** stays on this machine in `~/.openclaw/secrets/kijito-api-key` (0600). The plugin never prints or logs
it; error messages and logs are scrubbed of anything shaped like a Kijito key or claim secret.

## Uninstall

```bash
openclaw plugins uninstall kijito
```

This resets the memory slot to `memory-core`. Memories stay in Kijito until you delete them or the account; to
remove the saved key too, delete `~/.openclaw/secrets/kijito-api-key` and the `secrets.providers.kijito-key` entry.
A claimed account can be exported or deleted at https://kijito.ai/account.

## Development

```bash
npm install
npm run typecheck
npm test                 # unit tests, Kijito API mocked
npm run test:integration # real OpenClaw, isolated home, local fake Kijito + scripted model
npm run test:live        # ONE real round trip against api.kijito.ai; creates and deletes one account
```

The integration test expects OpenClaw at `.openclaw-test/oc/node_modules/openclaw`
(`mkdir -p .openclaw-test/oc && cd .openclaw-test/oc && npm init -y && npm i openclaw@2026.12.6`). It sets `HOME`,
`OPENCLAW_HOME`, `OPENCLAW_STATE_DIR` and `OPENCLAW_CONFIG_PATH` to a scratch folder, so it never touches your own
`~/.openclaw`.

Tested with OpenClaw 2026.11.10 through 2026.12.6 (the integration suite runs on each).

To publish a release to ClawHub, run `scripts/clawhub-publish.sh` from a clean checkout of the release commit after
`npm run build`. It passes the listing's topics and the source commit; add `--dry-run --json` to preview without
uploading.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
