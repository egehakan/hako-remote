// What each machine has said about its repositories, and what is being done to them from here. The list
// and each repository's changed files are kept so that going back shows them at once while fresh
// ones are fetched.

import { GIT_REPOS_TIMEOUT_MS, GIT_SWITCH_TIMEOUT_MS, GIT_WRITE_TIMEOUT_MS } from "@shared/git";
import type {
  ErrorCode,
  GitBranchesResult,
  GitChangedEvent,
  GitCommitResult,
  GitDiscardResult,
  GitFile,
  GitMergeAbortResult,
  GitMergeKind,
  GitMergeResult,
  GitPullResult,
  GitPushResult,
  GitRepo,
  GitReposResult,
  GitShowResult,
  GitStatusResult,
  GitSwitchKind,
  GitSwitchResult,
} from "@shared/protocol";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { type ConnectionSnapshot, relay, RpcFailure } from "@/lib/connection";
import { useRelaySnapshot } from "@/lib/hooks";
import { mergeByMachine } from "@/lib/machine-ids";
import {
  isOnline,
  MAC,
  machineLabel,
  machinesOf,
  onlineMachines,
  useMachine,
} from "@/lib/machines";

export type GitError = { code: ErrorCode | "disconnected"; message: string };

export type Loadable<T> = {
  data: T | null;
  error: GitError | null;
  loading: boolean;
};

export type ActionKind = "commit" | "push" | "pull" | "discard" | "switch" | "merge" | "abort";

/** The last thing done to a repository from here, for as long as it is worth showing. */
export type Activity = {
  kind: ActionKind;
  state: "running" | "done" | "failed";
  /** One line for the repository's row. */
  summary: string;
  /** What git printed, or what the Mac said instead. */
  output: string;
  code: GitError["code"] | null;
  at: number;
  /** A command that finished but left something to do, such as a merge that stopped at conflicts. */
  attention?: boolean;
};

const IDLE: Loadable<never> = { data: null, error: null, loading: false };
// Every key names the machine, then what is asked, then the repository, then anything more, a
// line each.
const reposKey = (machine: string) => `${machine}\nrepos`;
const statusKey = (machine: string, repo: string) => `${machine}\nstatus\n${repo}`;
const branchesKey = (machine: string, repo: string) => `${machine}\nbranches\n${repo}`;
const showKey = (machine: string, repo: string, commit: string) =>
  `${machine}\nshow\n${repo}\n${commit}`;
const machineOfKey = (key: string) => key.split("\n")[0];
const repoOfKey = (key: string) => key.split("\n")[2];
const isReposKey = (key: string) => key.split("\n")[1] === "repos";
/** One repository of one machine, for what is kept per repository. */
const repoId = (machine: string, repo: string) => `${machine}\n${repo}`;

const cache = new Map<string, Loadable<unknown>>();
const inFlight = new Map<string, Promise<void>>();
/** How many screens are showing each key right now. */
const shown = new Map<string, number>();
const activities = new Map<string, Activity>();
/** Goes up whenever a repository's files may have changed, so an open diff knows to look again. */
const epochs = new Map<string, number>();
/** Goes up when any repository of a machine may have changed. */
const everyEpochs = new Map<string, number>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function put(key: string, value: Loadable<unknown>): void {
  cache.set(key, value);
  emit();
}

export function toGitError(error: unknown): GitError {
  if (error instanceof RpcFailure) return { code: error.code, message: error.message };
  return { code: "failed", message: "" };
}

function load(key: string): Promise<void> {
  const running = inFlight.get(key);
  if (running) return running;
  const before = cache.get(key) ?? IDLE;
  put(key, { ...before, loading: true });
  const [machine, what, repo, commit] = key.split("\n");
  const request: Promise<unknown> =
    what === "repos"
      ? relay.request<GitReposResult>("git.repos", {}, GIT_REPOS_TIMEOUT_MS, machine)
      : what === "status"
        ? relay.request<GitStatusResult>("git.status", { repo }, undefined, machine)
        : what === "branches"
          ? relay.request<GitBranchesResult>("git.branches", { repo }, undefined, machine)
          : relay.request<GitShowResult>("git.show", { repo, commit }, undefined, machine);
  const done = request
    .then(
      (data) => {
        put(key, { data, error: null, loading: false });
        if (what === "status") putRepo(machine, (data as GitStatusResult).repo);
        if (what === "branches" || what === "show") noteHistorySupport(true, machine);
      },
      // What is already on screen stays there under the error, which says it may be out of date.
      (failure) => {
        const error = toGitError(failure);
        if (error.code === "not_supported" && (what === "branches" || what === "show")) {
          noteHistorySupport(false, machine);
        }
        put(key, { data: before.data, error, loading: false });
      },
    )
    .finally(() => inFlight.delete(key));
  inFlight.set(key, done);
  return done;
}

/** Puts what a machine just said about one repository into its list, which may be older. */
function putRepo(machine: string, repo: GitRepo): void {
  const key = reposKey(machine);
  const list = cache.get(key) as Loadable<GitReposResult> | undefined;
  if (!list?.data) return;
  const index = list.data.repos.findIndex((candidate) => candidate.path === repo.path);
  if (index === -1) return;
  const repos = list.data.repos.with(index, { ...repo, root: list.data.repos[index].root });
  put(key, { ...list, data: { repos } });
}

function useResource<T>(key: string | null, machine: string): Loadable<T> & { reload: () => void } {
  const online = isOnline(useRelaySnapshot(), machine);
  const state = useSyncExternalStore(
    subscribe,
    () => (key === null ? IDLE : (cache.get(key) ?? IDLE)) as Loadable<T>,
  );
  // Asks when the screen opens and again whenever the machine comes back.
  useEffect(() => {
    if (key === null) return;
    shown.set(key, (shown.get(key) ?? 0) + 1);
    if (online) void load(key);
    return () => {
      const left = (shown.get(key) ?? 1) - 1;
      if (left > 0) shown.set(key, left);
      else shown.delete(key);
    };
  }, [key, online]);
  const reload = useCallback(() => {
    if (key !== null) void load(key);
  }, [key]);
  return { ...state, reload };
}

/** A repository of the merged list, with the machine it is on. */
export type MachineRepo = GitRepo & { machine: string };

/** The repositories of several machines, as one list. */
export type MergedRepos = { repos: MachineRepo[] };

let merged: { inputs: unknown[]; result: Loadable<MergedRepos> } | null = null;

/**
 * The lists of `machines` as one, the Mac's first. While a list is loading or failed, what the
 * others say is still shown; an error is reported only when it says something about the list.
 */
function mergeRepos(machines: readonly string[]): Loadable<MergedRepos> {
  const inputs = machines.flatMap((machine) => [machine, cache.get(reposKey(machine))]);
  if (
    merged !== null &&
    merged.inputs.length === inputs.length &&
    merged.inputs.every((input, index) => input === inputs[index])
  ) {
    return merged.result;
  }
  const lists = machines.map(
    (machine) =>
      [machine, (cache.get(reposKey(machine)) ?? IDLE) as Loadable<GitReposResult>] as const,
  );
  const withData = lists.filter(([, list]) => list.data !== null);
  const errors = lists.map(([, list]) => list.error).filter((error) => error !== null);
  const result: Loadable<MergedRepos> = {
    data:
      withData.length === 0
        ? null
        : {
            repos: mergeByMachine(
              machines,
              new Map(withData.map(([machine, list]) => [machine, list.data!.repos])),
            ),
          },
    error:
      withData.length === 0
        ? (errors[0] ?? null)
        : (errors.find((error) => error.code !== "not_supported") ?? null),
    loading: lists.some(([, list]) => list.loading),
  };
  merged = { inputs, result };
  return result;
}

/** The machines whose repositories are listed: those online, or while the link is down, any known. */
function listedMachines(snapshot: ConnectionSnapshot): string[] {
  if (snapshot.link === "open") return onlineMachines(snapshot);
  return machinesOf(snapshot)
    .map((machine) => machine.id)
    .filter((machine) => cache.has(reposKey(machine)));
}

/** Every repository of every machine that is online, in one list. */
export function useRepos(): Loadable<MergedRepos> & { reload: () => void } {
  const snapshot = useRelaySnapshot();
  const machines = listedMachines(snapshot);
  const online = snapshot.link === "open" ? machines.join(",") : "";
  const state = useSyncExternalStore(subscribe, () => mergeRepos(machines));
  useEffect(() => {
    const keys = online === "" ? [] : online.split(",").map(reposKey);
    for (const key of keys) {
      shown.set(key, (shown.get(key) ?? 0) + 1);
      void load(key);
    }
    return () => {
      for (const key of keys) {
        const left = (shown.get(key) ?? 1) - 1;
        if (left > 0) shown.set(key, left);
        else shown.delete(key);
      }
    };
  }, [online]);
  const reload = useCallback(() => {
    for (const machine of online === "" ? [] : online.split(",")) void load(reposKey(machine));
  }, [online]);
  return { ...state, reload };
}

/** `machine` defaults to the machine of the screen (`useMachine`), here and below. */
export function useRepoStatus(
  repo: string | null,
  machine?: string,
): Loadable<GitStatusResult> & { reload: () => void } {
  const scope = useMachine();
  const on = machine ?? scope;
  return useResource<GitStatusResult>(repo === null ? null : statusKey(on, repo), on);
}

/** One repository as the list has it, for a screen that was opened by its address. */
export function useRepo(path: string | null, machine?: string): GitRepo | null {
  const scope = useMachine();
  const on = machine ?? scope;
  return useSyncExternalStore(subscribe, () => {
    if (path === null) return null;
    const status = cache.get(statusKey(on, path)) as Loadable<GitStatusResult> | undefined;
    const list = cache.get(reposKey(on)) as Loadable<GitReposResult> | undefined;
    const listed = list?.data?.repos.find((repo) => repo.path === path) ?? null;
    // The list knows which folder a repository belongs to; a status may be the newer of the two.
    return listed ?? status?.data?.repo ?? null;
  });
}

export function useActivity(repo: string | null, machine?: string): Activity | null {
  const scope = useMachine();
  const on = machine ?? scope;
  return useSyncExternalStore(subscribe, () =>
    repo === null ? null : (activities.get(repoId(on, repo)) ?? null),
  );
}

/** A repository's branches, for as long as something shows them. */
export function useBranches(
  repo: string | null,
  machine?: string,
): Loadable<GitBranchesResult> & { reload: () => void } {
  const scope = useMachine();
  const on = machine ?? scope;
  return useResource<GitBranchesResult>(repo === null ? null : branchesKey(on, repo), on);
}

/** One commit: its message and the files it changed. */
export function useCommit(
  repo: string | null,
  commit: string | null,
  machine?: string,
): Loadable<GitShowResult> & { reload: () => void } {
  const scope = useMachine();
  const on = machine ?? scope;
  return useResource<GitShowResult>(
    repo === null || commit === null ? null : showKey(on, repo, commit),
    on,
  );
}

export function useEpoch(repo: string, machine?: string): number {
  const scope = useMachine();
  const on = machine ?? scope;
  return useSyncExternalStore(
    subscribe,
    () => (epochs.get(repoId(on, repo)) ?? 0) + (everyEpochs.get(on) ?? 0),
  );
}

/**
 * Looks again at everything of a machine on screen, and forgets what is not, so that it is
 * fetched when opened.
 */
function refresh(machine: string, repo: string | null): void {
  for (const key of [...cache.keys()]) {
    if (machineOfKey(key) !== machine) continue;
    const list = isReposKey(key);
    if (!list && repo !== null && repoOfKey(key) !== repo) continue;
    if (shown.has(key)) void load(key);
    else if (!list) cache.delete(key);
  }
  if (repo === null) everyEpochs.set(machine, (everyEpochs.get(machine) ?? 0) + 1);
  else epochs.set(repoId(machine, repo), (epochs.get(repoId(machine, repo)) ?? 0) + 1);
  emit();
}

/** Reads one repository again because the owner asked: its files, its branches and its graph. */
export function refreshRepo(repo: string, machine: string = MAC): void {
  refresh(machine, repo);
}

// Branches, switching and the graph came after the rest, so the app on a machine may lack them
// while it has everything else. Whichever of their methods answers first says which it is.

export type HistorySupport = "unknown" | "yes" | "no";

const historySupport = new Map<string, HistorySupport>();
const probingHistory = new Set<string>();

export function noteHistorySupport(supported: boolean, machine: string = MAC): void {
  const next = supported ? "yes" : "no";
  if (historySupport.get(machine) === next) return;
  historySupport.set(machine, next);
  emit();
}

function probeHistorySupport(machine: string): void {
  if (probingHistory.has(machine) || (historySupport.get(machine) ?? "unknown") !== "unknown") {
    return;
  }
  probingHistory.add(machine);
  relay
    // Not a path, so an app that has the method refuses it without looking at any repository.
    .request("git.branches", { repo: "?" }, undefined, machine)
    .then(
      () => noteHistorySupport(true, machine),
      (failure) => {
        const { code } = toGitError(failure);
        // A machine that did not get to answer has said nothing about its age: asked again later.
        if (code === "agent_offline" || code === "timeout" || code === "disconnected") return;
        noteHistorySupport(code !== "not_supported", machine);
      },
    )
    .finally(() => {
      probingHistory.delete(machine);
    });
}

/** Whether the app on the screen's machine can list branches, switch them and show history. */
export function useHistorySupport(): HistorySupport {
  const machine = useMachine();
  const online = isOnline(useRelaySnapshot(), machine);
  const support = useSyncExternalStore(subscribe, () => historySupport.get(machine) ?? "unknown");
  useEffect(() => {
    if (online) probeHistorySupport(machine);
  }, [online, support, machine]);
  return support;
}

// Another app may be on the other end after a machine has been away.
const machinesUp = new Set<string>();
relay.subscribe(() => {
  const snapshot = relay.getSnapshot();
  const up = new Set(onlineMachines(snapshot));
  let changed = false;
  for (const machine of [...machinesUp]) {
    if (up.has(machine)) continue;
    machinesUp.delete(machine);
    if (historySupport.delete(machine)) changed = true;
  }
  for (const machine of up) machinesUp.add(machine);
  if (changed) emit();
});

// A machine may say when a repository changed. Several changes in a row are one look.
const changedTimers = new Map<string, number>();
/** The repositories of each machine that changed, or null when any may have. */
const changedRepos = new Map<string, Set<string> | null>();
relay.on("git.changed", (data, machine) => {
  const repo = (data as Partial<GitChangedEvent> | null)?.repo;
  const pending = changedRepos.has(machine) ? changedRepos.get(machine)! : new Set<string>();
  if (typeof repo === "string" && pending !== null) {
    pending.add(repo);
    changedRepos.set(machine, pending);
  } else {
    changedRepos.set(machine, null);
  }
  window.clearTimeout(changedTimers.get(machine));
  changedTimers.set(
    machine,
    window.setTimeout(() => {
      const repos = changedRepos.get(machine) ?? null;
      changedRepos.delete(machine);
      changedTimers.delete(machine);
      const settled =
        repos ??
        [...lingering.keys()]
          .filter((id) => id.startsWith(`${machine}\n`))
          .map((id) => id.slice(machine.length + 1));
      for (const path of settled) settleLingering(machine, path);
      if (repos === null) refresh(machine, null);
      else {
        for (const path of repos) {
          if (activities.get(repoId(machine, path))?.state !== "running") refresh(machine, path);
        }
      }
    }, 400),
  );
});

// The folders decide which repositories there are.
relay.on("workspace.changed", (_data, machine) => {
  if (shown.has(reposKey(machine))) void load(reposKey(machine));
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  for (const machine of onlineMachines(relay.getSnapshot())) refresh(machine, null);
});

// A switch of branch that the relay stopped waiting for is still going on: the app gives git four
// minutes, the relay one. Its line stays until the machine says the repository changed, or until
// the app's own limit has passed, and then the repository is read again.
const lingering = new Map<string, number>();
const LINGER_MS = 200_000;

/** How a machine is named in a line about it: "your Mac", "AWS". */
function where(machine: string): string {
  return machine === MAC ? "your Mac" : machineLabel(machine);
}

function linger(machine: string, repo: string, at: number, name: string): void {
  const id = repoId(machine, repo);
  window.clearTimeout(lingering.get(id));
  lingering.set(
    id,
    window.setTimeout(() => {
      settleLingering(machine, repo);
      refresh(machine, repo);
    }, LINGER_MS),
  );
  setActivity(machine, repo, {
    kind: "switch",
    state: "running",
    summary: `Still switching to ${name} on ${where(machine)}…`,
    output: "",
    code: null,
    at,
  });
}

function settleLingering(machine: string, repo: string): void {
  const id = repoId(machine, repo);
  const timer = lingering.get(id);
  if (timer === undefined) return;
  window.clearTimeout(timer);
  lingering.delete(id);
  if (activities.get(id)?.kind === "switch") setActivity(machine, repo, null);
}

const clearers = new Set<() => void>();

/** Registers what else has to be forgotten when the owner signs out. */
export function onGitCleared(clear: () => void): void {
  clearers.add(clear);
}

export function clearGit(): void {
  cache.clear();
  for (const timer of lingering.values()) window.clearTimeout(timer);
  lingering.clear();
  activities.clear();
  epochs.clear();
  everyEpochs.clear();
  drafts.clear();
  historySupport.clear();
  merged = null;
  for (const clear of clearers) clear();
  emit();
}

// Doing things

const DONE_SHOWN_MS = 8_000;

function setActivity(machine: string, repo: string, activity: Activity | null): void {
  const id = repoId(machine, repo);
  if (activity === null) activities.delete(id);
  else activities.set(id, activity);
  emit();
}

export function dismissActivity(repo: string, machine: string = MAC): void {
  if (activities.get(repoId(machine, repo))?.state !== "running") {
    setActivity(machine, repo, null);
  }
}

function failureSummary(kind: ActionKind, error: GitError, machine: string): string {
  const what = {
    commit: "Commit",
    push: "Push",
    pull: "Pull",
    discard: "Discard",
    switch: "Switch",
    merge: "Merge",
    abort: "Abort merge",
  }[kind];
  switch (error.code) {
    case "timeout":
      return `${what}: ${where(machine)} hasn’t answered yet`;
    case "disconnected":
    case "agent_offline":
      return `${what}: the connection dropped`;
    case "busy":
      return `${what} is waiting: git is busy in this repository`;
    default:
      return `${what} failed`;
  }
}

export type Outcome<T> =
  | { ok: true; result: T }
  /** `pending` is true when no answer came but the command is still running on the machine. */
  | { ok: false; error: GitError; pending?: boolean };

async function act<T extends { repo: GitRepo }>(
  machine: string,
  repo: string,
  kind: ActionKind,
  running: string,
  request: () => Promise<T>,
  done: (result: T) => { summary: string; output: string; attention?: boolean },
): Promise<Outcome<T>> {
  const at = Date.now();
  const id = repoId(machine, repo);
  setActivity(machine, repo, {
    kind,
    state: "running",
    summary: running,
    output: "",
    code: null,
    at,
  });
  let outcome: Outcome<T>;
  try {
    const result = await request();
    putRepo(machine, result.repo);
    setActivity(machine, repo, { kind, state: "done", ...done(result), code: null, at });
    window.setTimeout(() => {
      const current = activities.get(id);
      if (current?.at === at && current.state === "done") setActivity(machine, repo, null);
    }, DONE_SHOWN_MS);
    outcome = { ok: true, result };
  } catch (failure) {
    const error = toGitError(failure);
    setActivity(machine, repo, {
      kind,
      state: "failed",
      summary: failureSummary(kind, error, machine),
      output: error.message,
      code: error.code,
      at,
    });
    outcome = { ok: false, error };
  }
  // A command that failed may have changed things too: a pull that stopped at a conflict has.
  refresh(machine, repo);
  if (shown.has(reposKey(machine))) void load(reposKey(machine));
  return outcome;
}

/** `machine` is the repository's machine, here and below. */
export function commit(
  repo: string,
  message: string,
  machine: string = MAC,
): Promise<Outcome<GitCommitResult>> {
  return act(
    machine,
    repo,
    "commit",
    "Committing…",
    () =>
      relay.request<GitCommitResult>(
        "git.commit",
        { repo, message },
        GIT_WRITE_TIMEOUT_MS,
        machine,
      ),
    (result) => ({ summary: `Committed ${result.commit.slice(0, 7)}`, output: result.output }),
  );
}

export function push(repo: GitRepo, machine: string = MAC): Promise<Outcome<GitPushResult>> {
  const publishing = repo.branch !== null && repo.upstream === null;
  return act(
    machine,
    repo.path,
    "push",
    publishing ? `Publishing ${repo.branch}…` : "Pushing…",
    () =>
      relay.request<GitPushResult>("git.push", { repo: repo.path }, GIT_WRITE_TIMEOUT_MS, machine),
    (result) => ({
      summary: result.published
        ? `Published to ${result.repo.upstream ?? "the remote"}`
        : `Pushed to ${result.repo.upstream ?? "the remote"}`,
      output: result.output,
    }),
  );
}

export function pull(repo: GitRepo, machine: string = MAC): Promise<Outcome<GitPullResult>> {
  return act(
    machine,
    repo.path,
    "pull",
    "Pulling…",
    () =>
      relay.request<GitPullResult>("git.pull", { repo: repo.path }, GIT_WRITE_TIMEOUT_MS, machine),
    (result) => ({
      summary: /already up to date/i.test(result.output)
        ? "Already up to date"
        : `Pulled from ${result.repo.upstream ?? "the remote"}`,
      output: result.output,
    }),
  );
}

export function discard(
  repo: string,
  file: GitFile | null,
  machine: string = MAC,
): Promise<Outcome<GitDiscardResult>> {
  const name = file === null ? null : file.path.slice(file.path.lastIndexOf("/") + 1);
  return act(
    machine,
    repo,
    "discard",
    "Discarding…",
    () =>
      relay.request<GitDiscardResult>(
        "git.discard",
        file === null ? { repo } : { repo, path: file.path, old_path: file.old_path },
        GIT_WRITE_TIMEOUT_MS,
        machine,
      ),
    () => ({
      summary: name === null ? "Discarded all changes" : `Discarded ${name}`,
      output: "",
    }),
  );
}

/** What a switch is asked for: a branch there is, or the name of one to make at the current commit. */
export type SwitchTarget = { branch: string; kind: GitSwitchKind };

/** The name the branch has once it is checked out: a remote branch loses its remote. */
function switchedName({ branch, kind }: SwitchTarget): string {
  return kind === "remote" ? branch.slice(branch.indexOf("/") + 1) : branch;
}

export async function switchBranch(
  repo: GitRepo,
  target: SwitchTarget,
  machine: string = MAC,
): Promise<Outcome<GitSwitchResult & { repo: GitRepo }>> {
  const name = switchedName(target);
  const outcome = await runSwitch(machine, repo, target, name);
  if (!outcome.ok && outcome.error.code === "timeout") {
    linger(machine, repo.path, Date.now(), name);
    return { ok: false, error: outcome.error, pending: true };
  }
  return outcome;
}

function runSwitch(
  machine: string,
  repo: GitRepo,
  target: SwitchTarget,
  name: string,
): Promise<Outcome<GitSwitchResult & { repo: GitRepo }>> {
  return act(
    machine,
    repo.path,
    "switch",
    target.kind === "new" ? `Creating ${name}…` : `Switching to ${name}…`,
    async () => {
      const result = await relay.request<GitSwitchResult>(
        "git.switch",
        { repo: repo.path, branch: target.branch, kind: target.kind },
        GIT_SWITCH_TIMEOUT_MS,
        machine,
      );
      // The switch says where HEAD is now; what the branch tracks comes with the files.
      const moved: GitRepo = {
        ...repo,
        branch: result.current,
        head: result.head,
        upstream: null,
        ahead: 0,
        behind: 0,
      };
      const status = await relay
        .request<GitStatusResult>("git.status", { repo: repo.path }, undefined, machine)
        .catch(() => null);
      return { ...result, repo: status?.repo ?? moved };
    },
    (result) => ({
      summary:
        target.kind === "new"
          ? `Created ${result.current ?? name} and switched to it`
          : `Switched to ${result.current ?? name}`,
      output: "",
    }),
  );
}

/** A branch to merge into the current one. */
export type MergeTarget = { branch: string; kind: GitMergeKind };

/** Reads the repository after a command whose answer does not describe it. */
async function repoAfter(machine: string, repo: GitRepo): Promise<GitRepo> {
  const status = await relay
    .request<GitStatusResult>("git.status", { repo: repo.path }, undefined, machine)
    .catch(() => null);
  return status?.repo ?? repo;
}

const MERGE_SUMMARY: Record<GitMergeResult["outcome"], (branch: string, count: number) => string> =
  {
    up_to_date: () => "Already up to date",
    fast_forward: (branch) => `Fast-forwarded to ${branch}`,
    merged: (branch) => `Merged ${branch}`,
    conflicts: (branch, count) =>
      `Merging ${branch} stopped at ${count === 1 ? "1 conflict" : `${count} conflicts`}`,
  };

export function mergeBranch(
  repo: GitRepo,
  target: MergeTarget,
  machine: string = MAC,
): Promise<Outcome<GitMergeResult & { repo: GitRepo }>> {
  return act(
    machine,
    repo.path,
    "merge",
    `Merging ${target.branch} into ${repo.branch ?? "HEAD"}…`,
    async () => {
      const result = await relay.request<GitMergeResult>(
        "git.merge",
        { repo: repo.path, branch: target.branch, kind: target.kind },
        GIT_WRITE_TIMEOUT_MS,
        machine,
      );
      return { ...result, repo: await repoAfter(machine, repo) };
    },
    (result) => ({
      summary: MERGE_SUMMARY[result.outcome](target.branch, result.conflicts.length),
      output: result.output,
      attention: result.outcome === "conflicts",
    }),
  );
}

export function abortMerge(
  repo: GitRepo,
  machine: string = MAC,
): Promise<Outcome<GitMergeAbortResult & { repo: GitRepo }>> {
  return act(
    machine,
    repo.path,
    "abort",
    "Aborting the merge…",
    async () => {
      const result = await relay.request<GitMergeAbortResult>(
        "git.merge_abort",
        { repo: repo.path },
        undefined,
        machine,
      );
      return { ...result, repo: await repoAfter(machine, repo) };
    },
    () => ({ summary: "Merge aborted", output: "" }),
  );
}

// A commit message survives closing the sheet, a failed commit and a look at a diff.
const drafts = new Map<string, string>();

export const commitDrafts = {
  get: (repo: string, machine: string = MAC): string => drafts.get(repoId(machine, repo)) ?? "",
  set(repo: string, message: string, machine: string = MAC): void {
    if (message === "") drafts.delete(repoId(machine, repo));
    else drafts.set(repoId(machine, repo), message);
  },
};

// Choices this device remembers.

export type GitPrefs = {
  /** Soft wrap in a diff; null follows the screen (a phone wraps, a wide screen does not). */
  wrap: boolean | null;
  /** Whether a commit is pushed straight away, as last chosen. */
  pushAfterCommit: boolean;
  /** Whether a repository's changed files and its graph are unfolded. */
  changesOpen: boolean;
  graphOpen: boolean;
};

const STORAGE_KEY = "hako.git.v1";

function readPrefs(): GitPrefs {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Partial<GitPrefs>;
    return {
      wrap: typeof stored.wrap === "boolean" ? stored.wrap : null,
      pushAfterCommit: stored.pushAfterCommit === true,
      changesOpen: stored.changesOpen !== false,
      graphOpen: stored.graphOpen !== false,
    };
  } catch {
    return { wrap: null, pushAfterCommit: false, changesOpen: true, graphOpen: true };
  }
}

let prefs = readPrefs();
const prefListeners = new Set<() => void>();

export const gitPrefs = {
  subscribe(listener: () => void): () => void {
    prefListeners.add(listener);
    return () => prefListeners.delete(listener);
  },
  get: (): GitPrefs => prefs,
  set(change: Partial<GitPrefs>): void {
    prefs = { ...prefs, ...change };
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
    } catch {
      // Private browsing or a full disk: the choice still holds until the page is closed.
    }
    for (const listener of prefListeners) listener();
  },
};

export function useGitPrefs(): GitPrefs {
  return useSyncExternalStore(gitPrefs.subscribe, gitPrefs.get);
}
