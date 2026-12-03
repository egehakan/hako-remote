import { CloudIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { useRelaySnapshot } from "@/lib/hooks";
import { labelOf, MAC, machinesOf } from "@/lib/machines";
import { cn } from "@/lib/utils";

/** The small tag that says an item is on another machine than the Mac ("AWS"). The Mac has none. */
export function MachineTag({ machine, className }: { machine: string; className?: string }) {
  const snapshot = useRelaySnapshot();
  if (machine === MAC) return null;
  return (
    <Badge variant="outline" className={cn("h-4.5 px-1.5 text-[0.6875rem]", className)}>
      {labelOf(snapshot, machine)}
    </Badge>
  );
}

/**
 * One short line for each machine that is offline while another is online ("Mac offline"), so a
 * merged list says why some of its items are missing. Nothing for a relay that holds the Mac alone.
 */
export function MachineOfflineLines({ className }: { className?: string }) {
  const snapshot = useRelaySnapshot();
  if (snapshot.link !== "open" || snapshot.machines === null || snapshot.machines.length < 2) {
    return null;
  }
  const machines = machinesOf(snapshot);
  if (!machines.some((machine) => machine.online)) return null;
  const offline = machines.filter((machine) => !machine.online);
  if (offline.length === 0) return null;
  return (
    <ul className={cn("flex flex-col gap-1", className)} aria-label="Machines offline">
      {offline.map((machine) => (
        <li
          key={machine.id}
          className="flex items-center gap-2 px-1 text-[0.8125rem] leading-5 text-muted-foreground"
        >
          <CloudIcon className="size-3.5 opacity-60" aria-hidden />
          {machine.label} offline
        </li>
      ))}
    </ul>
  );
}
