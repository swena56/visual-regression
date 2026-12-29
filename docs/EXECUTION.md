# How runs are executed

How a scenario run gets from the queue to a result, what happens when something breaks on the way, and why it was built like this. For the settings see the README; for operating the server see the [runbook](RUNBOOK.md).

## The life of a scenario run

A run has one item per scenario and screen size, and per row when the scenario has a table. Each item is in one of ten states:

```
queued → preparing → executing ⇄ stabilizing → comparing → … → finalizing → completed
                                                                          → failed | timed_out | cancelled
```

- Every running state can also end in `failed`, `timed_out` or `cancelled`, or go back to `queued` when the worker is lost or stops.
- `run_items.status` stores the coarse state (`queued`, `running`, `done`, `script_failure`, `infra_failure`, `timed_out`, `cancelled`), and `phase` how far a running one is. `src/shared/execution.ts` turns the two into the one state people see, and lists what may follow what.
- **A terminal state is final.** A database trigger refuses any change of it. Repeating a scenario adds a new item next to the old one.

`failed` covers two cases that need different answers. `script_failure` is about the scenario or the page and is never repeated by itself. `infra_failure` is about the browser, the worker or the server.

### Leases

PostgreSQL is the queue. A claim gives the item a new `lease_id`, and every later write of that worker names it: progress, captures, files and the result. A worker that lost its item can therefore write nothing, even if the same worker claimed the item again in the meantime.

| What happens | What follows |
|---|---|
| The browser crashes | The attempt does not count. Another starts after 2 s, then 4 s, up to `MAX_ITEM_ATTEMPTS`. Then `infra_failure` |
| The worker is killed | Its heartbeat, sent every 5 s, stops. After `ORPHAN_TIMEOUT_MS` (60 s) another worker takes the item, or it fails when the attempts are used up |
| The worker is stopped (SIGTERM) | After a grace period its items go back to the queue. This does not cost an attempt |
| The worker cannot reach the database | It keeps trying to save the result for about 14 s. After `ORPHAN_TIMEOUT_MS` without contact it stops the scenario by itself, because the item may already be someone else's |
| The worker hangs | Heartbeats stop once a claim is older than the scenario's time limit plus five minutes |
| Someone cancels | Noticed within half a second. The browser is ended, the item becomes `cancelled` |
| The same start request arrives twice | With an `Idempotency-Key` header, the first run is returned again |

An item that already has captures is not repeated automatically: the second attempt could hide what the first one saw. It ends as `infra_failure`, and **Retry failed** repeats it on purpose.

When two items fail with the same connection error for the run's own address (certificate, unknown host, connection refused) and nothing in the run has worked, the items still queued fail with that error without being started. Timeouts and script errors do not count, because they can belong to one page. The run fails, and **Retry failed** repeats all of them.

Browsers and script processes carry a mark of the server that started them. A server that starts looks for marks of servers that no longer run, and ends what they left behind.

### Starting a scenario

A scenario run starts a sandboxed process and a browser of its own. The **Diagnostics** page says what that time went to (*Of preparing*): the process, the script, the browser, the page, resetting test data, and waiting for a turn. Where a worker has more slots than the machine has processors, browsers start one after another, because started side by side each takes longer than both in turn.

Whether two slots on one processor are faster than one depends on how much the pages wait for the network. Eight small local pages took 34 and 44 s with one slot, 39 and 43 s with two (`scripts/reliability-bench.mts . slots`, 2026-12-28), so the default stays at two in Docker.

## Isolation

Each scenario runs in a process of its own that is thrown away afterwards. It gets none of the server's variables, and has limits:

| Limit | Setting | Default |
|---|---|---|
| Time | project setting | 120 s |
| Memory of the script | `SCRIPT_MEMORY_MB` | 1024 MB |
| Memory of script and browser together | `RUN_MEMORY_MB` | 4096 MB |
| Processor time of both | `RUN_CPU_SECONDS` | none |

The last two are checked once a second by reading `/proc`, so they work on Linux only, and something that grows very fast can exceed them for a moment.

**The sandbox.** A process without secrets in its variables can still read files. Before this version, a script could read `.env`, and in Docker the variables of the server through `/proc`. With [bubblewrap](https://github.com/containers/bubblewrap) installed, each script now sees only the system's programs, this application's code, the scripts folder (all read-only) and its own temporary folder. It does not see `.env`, stored images, backups, certificates, home folders or other processes.

`SCRIPT_SANDBOX` decides:

- `auto` (default outside Docker): used where it works. Where it does not, the server logs a warning and the Monitor page says so.
- `required` (default in Docker): without it no script runs. The worker does not start, and the step debugger refuses.
- `off`

**In Docker** scenarios run in the `worker` container. It has a read-only file system, no capabilities, and limits for memory, processor and processes. Docker normally forbids what the sandbox needs, so `app` and `worker` run with Docker's own system call filter replaced by `docker/seccomp.json`, which blocks fewer calls. The exchange is a somewhat weaker wall around the container for a wall around every single script. Some hosts forbid sandboxes altogether; [the runbook](RUNBOOK.md#the-worker-refuses-to-start) says what to do. `docker-compose.single.yml` puts the worker back into the server's container.

The recorder and the step debugger run in the server. Their custom code and their browser are sandboxed under the same setting.

**The network.** A project can limit its scenarios to a list of hosts. The sandbox then has an empty network, and the only way out is a proxy in the worker that knows the list (`src/server/jobs/netProxy.ts`). This covers pages, frames, web sockets and redirects as well as the script's own requests. What was blocked is in the scenario's log.

- `fetch` and `http` in a script use the proxy by themselves (Node 22.21 or newer). Other connections, such as a database client, fail.
- The list names hosts, not ports.
- Without a sandbox the browser enforces the list by itself, for pages only. Diagnostics records which of the two applied (`networkLimit`).
- Without a list, scripts reach whatever the worker's container reaches.

**The next scenario's process.** After a scenario, the worker starts the process and browser for the next one and keeps them for up to `WARM_BROWSER_MINUTES`. They have run nothing, are used once and are thrown away like any other. The waiting browser needs about 450 MB, and is not started when less than 1 GB is free. Where the worker has a processor to spare, it is started while the scenario before is still running.

## The same picture every time

Fixed for every capture: browser build, screen size, pixel ratio, light or dark colours, time zone, locale, no animations, no caret, reduced motion. On request: clock, `Math.random`, `crypto`, test data, and conditions for "ready". Size, pixel ratio and colours are read back from the browser before the script starts, and a mismatch fails the run as an infrastructure problem.

A screenshot counts when several frames in a row are identical. If they never are, the capture is `unstable`: it is not compared, cannot become a reference, and is not hidden behind a retry. Instead it keeps the last two frames that differed, the difference, the page's HTML, and a list of likely causes with what to do about each (`src/server/capture/advice.ts`): a clock, changing data, content that comes late, something still drawing, a layout that shifts, a font that did not load.

## What is recorded

The **Diagnostics** page of a scenario run has all of it in one place: state changes and retries with reasons, a picture before each step, the page when it failed, exceptions with their stack, console, requests, the timeline, resources, environment, commit and pull request, and **what is different from the last time it worked**. `GET /api/run-items/<id>/diagnostics` returns the same, and `/trace` a file for [ui.perfetto.dev](https://ui.perfetto.dev).

- Taken out: secret variables, sign-in passwords, anything that looks like a credential, and what matches the project's own patterns. Field contents are not in the HTML. In pictures, password and card fields and elements masked with `actions.mask` are covered.
- Pictures and HTML are deleted after 14 days (project setting). The text stays as long as the run.

**Failures with the same cause.** The run page puts failures together that share a failed request, an error page or an exception (`src/shared/causes.ts`). Such a clue counts only when at least two failures have it and no scenario that worked does. The rest are grouped by their message. Numbers, ids, hosts and query strings are ignored when comparing. It is a hint about where to look first, not proof. Insights adds the causes up over the runs of a period.

## Watching

The run page follows a run through server-sent events. Lines are numbered per run, so a browser that was cut off asks for what it missed. Where streams do not get through, the page asks every few seconds. Nothing about a run depends on somebody watching. The **Monitor** page shows workers, queue and everything that is running.

## References

A reference changes only through a promotion or a rollback, and both add a revision. Checked in the same transaction:

- the capture settled, and its scenario finished
- the image is still intact on disk
- the reference is the one the reviewer saw, and nobody decided differently since
- it was made in the same environment (browser, system, fonts, size, locale, clock). If not, the reviewer has to agree

The database checks the core of this by itself: history cannot be edited, the current reference has to be its newest revision, and a promoted revision needs a settled capture of a finished scenario with the same image.

A reference image that is missing or damaged **fails** the scenario. It is never treated as "no reference yet", because approving the new picture would then replace one that nobody compared. Every image in use is checked once a day, from the Access page, or with `npm run verify`.

## Decisions

| Decision | Instead of | Because |
|---|---|---|
| Keep PostgreSQL as the queue | Redis or a message broker | One system to back up, and a result and its state change commit together |
| Coarse `status` plus `phase` | Ten values in one column | Everything that asked "is it running?" keeps working, and so does version 1.0 on the same database |
| `lease_id` per claim | Worker name | The same worker can claim an item twice |
| One claim at a time (advisory lock) | Claims side by side | Counting a project's running items and adding one has to be one step. A claim takes milliseconds, a scenario takes seconds |
| Server-sent events reading the database | WebSockets, `LISTEN/NOTIFY` | One direction is enough, reconnecting is built into browsers, and it works with any number of servers |
| bubblewrap | A container per scenario | No access to the Docker socket, which would be a way to control the whole machine. It also starts faster |
| An empty network plus a proxy in the worker | Firewall rules, or name rules in the browser alone | Needs no privileges, covers the script as well as the page, and HTTPS stays unread |
| Processes prepared in advance, used once | Reusing one browser | Nothing can be carried over from one scenario to the next |
| Pictures before steps, sent at once | A video | Small, and still there when the process has to be killed |

## Projects and access

An API token can be limited to projects. It then sees and changes only those; anything else answers "not found". Routes without a rule in `src/server/security/scope.ts` are closed to such tokens, so a new route is safe until someone decides.

This separates access, not tenants. Someone who may edit scripts in one project can read the script files of others, because scripts share a folder. People who sign in through single sign-on, and admin tokens, reach every project. Limited tokens cannot use the recorder.
