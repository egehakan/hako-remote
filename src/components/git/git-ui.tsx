import type { GitFile, GitRepo } from "@shared/protocol";
import { createContext, type ReactNode, use, useCallback, useMemo, useState } from "react";
import { BranchPicker } from "@/components/git/branch-picker";
import { CommitSheet } from "@/components/git/commit-sheet";
import { DiscardDialog } from "@/components/git/discard-dialog";
import { AbortMergeDialog, ConfirmMergeDialog, type Merging } from "@/components/git/merge-dialogs";
import { MoreSheet } from "@/components/git/more-sheet";
import { OutputSheet } from "@/components/git/output-sheet";
import {
  abortMerge,
  discard,
  mergeBranch,
  type MergeTarget,
  pull,
  push,
  switchBranch,
  type SwitchTarget,
} from "@/lib/git/store";
import { mergeSupport } from "@/lib/probe";
import { useRelaySnapshot } from "@/lib/hooks";
import { isOnline, MAC, MachineScope, useMachine } from "@/lib/machines";
import { navigate, routes } from "@/lib/route";

export type GitUi = {
  /** False while there is nobody to send a command to. */
  canAct: boolean;
  askCommit: (repo: GitRepo) => void;
  /** Asks before throwing away one file's changes, or with `null` every change in the repository. */
  askDiscard: (repo: GitRepo, file: GitFile | null) => void;
  showMore: (repo: GitRepo) => void;
  showOutput: (repo: GitRepo) => void;
  /** Opens the list of branches to switch to, with the making of a new one. */
  pickBranch: (repo: GitRepo) => void;
  push: (repo: GitRepo) => void;
  pull: (repo: GitRepo) => void;
  /** Asks before abandoning the merge in progress, named by the branch being merged. */
  askAbortMerge: (repo: GitRepo, branch: string | null) => void;
};

/** The provider's own: every action takes the machine of the repository first. */
type MachineGitUi = {
  [K in Exclude<keyof GitUi, "canAct">]: GitUi[K] extends (...args: infer A) => infer R
    ? (machine: string, ...args: A) => R
    : never;
};

const GitUiContext = createContext<MachineGitUi | null>(null);

/** Source control's sheets and commands, for the repositories of the screen's machine. */
export function useGitUi(): GitUi {
  const ui = use(GitUiContext);
  if (ui === null) throw new Error("useGitUi needs a GitUiProvider above it");
  const machine = useMachine();
  const canAct = isOnline(useRelaySnapshot(), machine);
  return useMemo<GitUi>(
    () => ({
      canAct,
      askCommit: (repo) => ui.askCommit(machine, repo),
      askDiscard: (repo, file) => ui.askDiscard(machine, repo, file),
      showMore: (repo) => ui.showMore(machine, repo),
      showOutput: (repo) => ui.showOutput(machine, repo),
      pickBranch: (repo) => ui.pickBranch(machine, repo),
      push: (repo) => ui.push(machine, repo),
      pull: (repo) => ui.pull(machine, repo),
      askAbortMerge: (repo, branch) => ui.askAbortMerge(machine, repo, branch),
    }),
    [ui, machine, canAct],
  );
}

/** A repository a sheet is open for, and its machine. */
type Target = { path: string; machine: string };

type Discarding = { repo: GitRepo; file: GitFile | null; machine: string };

/**
 * Owns the sheets and the dialog of source control, so that every row and every screen opens the
 * same ones. Each keeps what it was opened for while it slides away.
 */
export function GitUiProvider({ children }: { children: ReactNode }) {
  const [committing, setCommitting] = useState<Target | null>(null);
  const [commitOpen, setCommitOpen] = useState(false);
  const [more, setMore] = useState<Target | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [output, setOutput] = useState<Target | null>(null);
  const [outputOpen, setOutputOpen] = useState(false);
  const [discarding, setDiscarding] = useState<Discarding | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [branching, setBranching] = useState<Target | null>(null);
  const [branchOpen, setBranchOpen] = useState(false);
  const [merging, setMerging] = useState<(Merging & { machine: string }) | null>(null);
  const [mergeOpen, setMergeOpen] = useState(false);
  const [aborting, setAborting] = useState<{
    repo: GitRepo;
    branch: string | null;
    machine: string;
  } | null>(null);
  const [abortOpen, setAbortOpen] = useState(false);

  const showOutput = useCallback((machine: string, repo: GitRepo) => {
    setOutput({ path: repo.path, machine });
    setOutputOpen(true);
  }, []);

  // A command that failed says why at once; nothing is tried a second time by itself.
  const runPush = useCallback(
    (machine: string, repo: GitRepo) => {
      void push(repo, machine).then((outcome) => {
        if (!outcome.ok) showOutput(machine, repo);
      });
    },
    [showOutput],
  );
  const runPull = useCallback(
    (machine: string, repo: GitRepo) => {
      void pull(repo, machine).then((outcome) => {
        if (!outcome.ok) showOutput(machine, repo);
      });
    },
    [showOutput],
  );

  // Git refuses a switch that would lose something, and what it said is shown at once.
  const runSwitch = useCallback(
    (machine: string, repo: GitRepo, target: SwitchTarget) => {
      void switchBranch(repo, target, machine).then((outcome) => {
        if (!outcome.ok && !outcome.pending) showOutput(machine, repo);
      });
    },
    [showOutput],
  );

  const askMerge = useCallback((machine: string, repo: GitRepo, target: MergeTarget) => {
    setMerging({ repo, target, machine });
    setMergeOpen(true);
  }, []);

  // A merge that stops at conflicts is not a failure: the repository's banner takes it from there.
  const confirmMerge = useCallback(
    ({ repo, target, machine }: Merging & { machine: string }) => {
      setMergeOpen(false);
      void mergeBranch(repo, target, machine).then((outcome) => {
        if (outcome.ok) return;
        if (outcome.error.code === "not_supported") mergeSupport.unsupported(machine);
        showOutput(machine, repo);
      });
    },
    [showOutput],
  );

  const confirmAbort = useCallback(
    (machine: string, repo: GitRepo) => {
      setAbortOpen(false);
      void abortMerge(repo, machine).then((outcome) => {
        if (!outcome.ok) showOutput(machine, repo);
      });
    },
    [showOutput],
  );

  const confirmDiscard = useCallback(
    ({ repo, file, machine }: Discarding) => {
      setDiscardOpen(false);
      void discard(repo.path, file, machine).then((outcome) => {
        if (!outcome.ok) {
          showOutput(machine, repo);
          return;
        }
        // The diff that was open is of a file that has nothing left to show.
        const open = file === null ? null : routes.diff(repo.path, file.path, machine);
        if (open !== null && window.location.hash === open) {
          navigate(routes.repo(repo.path, machine), { replace: true });
        }
      });
    },
    [showOutput],
  );

  const ui = useMemo<MachineGitUi>(
    () => ({
      askCommit: (machine, repo) => {
        setCommitting({ path: repo.path, machine });
        setCommitOpen(true);
      },
      askDiscard: (machine, repo, file) => {
        setDiscarding({ repo, file, machine });
        setDiscardOpen(true);
      },
      showMore: (machine, repo) => {
        setMore({ path: repo.path, machine });
        setMoreOpen(true);
      },
      showOutput,
      pickBranch: (machine, repo) => {
        setBranching({ path: repo.path, machine });
        setBranchOpen(true);
      },
      push: runPush,
      pull: runPull,
      askAbortMerge: (machine, repo, branch) => {
        setAborting({ repo, branch, machine });
        setAbortOpen(true);
      },
    }),
    [showOutput, runPush, runPull],
  );

  // Each sheet belongs to the machine of the repository it was opened for.
  const commitMachine = committing?.machine;
  const branchMachine = branching?.machine;
  return (
    <GitUiContext value={ui}>
      {children}
      <MachineScope machine={commitMachine ?? MAC}>
        <CommitSheet
          repoPath={committing?.path ?? null}
          open={commitOpen}
          onOpenChange={setCommitOpen}
          onCommitted={(repo, thenPush) => {
            setCommitOpen(false);
            if (thenPush) runPush(commitMachine ?? MAC, repo);
          }}
        />
      </MachineScope>
      <MachineScope machine={more?.machine ?? MAC}>
        <MoreSheet repoPath={more?.path ?? null} open={moreOpen} onOpenChange={setMoreOpen} />
      </MachineScope>
      <MachineScope machine={output?.machine ?? MAC}>
        <OutputSheet
          repoPath={output?.path ?? null}
          open={outputOpen}
          onOpenChange={setOutputOpen}
        />
      </MachineScope>
      <MachineScope machine={branchMachine ?? MAC}>
        <BranchPicker
          repoPath={branching?.path ?? null}
          open={branchOpen}
          onOpenChange={setBranchOpen}
          onPick={(repo, target) => runSwitch(branchMachine ?? MAC, repo, target)}
          onMerge={(repo, target) => askMerge(branchMachine ?? MAC, repo, target)}
        />
      </MachineScope>
      <MachineScope machine={merging?.machine ?? MAC}>
        <ConfirmMergeDialog
          merging={merging}
          open={mergeOpen}
          onCancel={() => setMergeOpen(false)}
          onConfirm={(confirmed) =>
            confirmMerge({ ...confirmed, machine: merging?.machine ?? MAC })
          }
        />
      </MachineScope>
      <MachineScope machine={aborting?.machine ?? MAC}>
        <AbortMergeDialog
          repo={aborting?.repo ?? null}
          branch={aborting?.branch ?? null}
          open={abortOpen}
          onCancel={() => setAbortOpen(false)}
          onConfirm={(repo) => confirmAbort(aborting?.machine ?? MAC, repo)}
        />
      </MachineScope>
      <MachineScope machine={discarding?.machine ?? MAC}>
        <DiscardDialog
          target={discarding}
          open={discardOpen}
          onCancel={() => setDiscardOpen(false)}
          onConfirm={(target) => confirmDiscard({ ...target, machine: discarding?.machine ?? MAC })}
        />
      </MachineScope>
    </GitUiContext>
  );
}
