import Link from "next/link";
import { ChevronRight } from "lucide-react";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { StatusBadge } from "./status-badge";
import { Badge } from "@/components/ui/badge";
import { formatDateTime, formatPhone } from "@/lib/format";
import { Chip } from "@/components/portal/visual";
import type { ClientHealth, HealthCell } from "@/lib/client-health";
import type { Client } from "@/db/schema";

function Cell({ cell }: { cell: HealthCell | undefined }) {
  if (!cell) return <span className="text-muted-foreground">—</span>;
  return (
    <Chip tone={cell.tone} dot title={cell.title}>
      {cell.text}
    </Chip>
  );
}

export function ClientsTable({
  clients,
  health = new Map(),
}: {
  clients: Client[];
  /** Per-client health (last call, calendar, forwarding, minutes), by client id. */
  health?: Map<string, ClientHealth>;
}) {
  return (
    <div className="overflow-hidden rounded-xl border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Business</TableHead>
            <TableHead>Status</TableHead>
            <TableHead className="hidden sm:table-cell">Phone</TableHead>
            <TableHead className="hidden md:table-cell">Last call</TableHead>
            <TableHead className="hidden md:table-cell">Calendar</TableHead>
            <TableHead className="hidden lg:table-cell">Forwarding</TableHead>
            <TableHead className="hidden lg:table-cell">Minutes</TableHead>
            <TableHead className="hidden xl:table-cell">Industry</TableHead>
            <TableHead className="hidden xl:table-cell">Added</TableHead>
            <TableHead className="w-8" />
          </TableRow>
        </TableHeader>
        <TableBody>
          {clients.map((c) => (
            <TableRow key={c.id} className="cursor-pointer">
              <TableCell className="font-medium">
                <Link href={`/clients/${c.id}`} className="block hover:underline">
                  {c.name}
                </Link>
              </TableCell>
              <TableCell>
                <div className="flex items-center gap-1.5">
                  {c.setupFlags?.suspended ? <Badge variant="destructive">Suspended</Badge> : null}
                  <StatusBadge status={c.status} />
                </div>
              </TableCell>
              <TableCell className="hidden text-muted-foreground sm:table-cell">
                {formatPhone(c.retellPhoneNumber)}
              </TableCell>
              <TableCell className="hidden md:table-cell" data-testid="health-last-call">
                <Cell cell={health.get(c.id)?.lastCall} />
              </TableCell>
              <TableCell className="hidden md:table-cell" data-testid="health-calendar">
                <Cell cell={health.get(c.id)?.calendar} />
              </TableCell>
              <TableCell className="hidden lg:table-cell" data-testid="health-forwarding">
                <Cell cell={health.get(c.id)?.forwarding} />
              </TableCell>
              <TableCell className="hidden lg:table-cell" data-testid="health-minutes">
                <Cell cell={health.get(c.id)?.minutes} />
              </TableCell>
              <TableCell className="hidden text-muted-foreground xl:table-cell">
                {c.industry ?? "—"}
              </TableCell>
              <TableCell className="hidden text-muted-foreground xl:table-cell">
                {formatDateTime(c.createdAt)}
              </TableCell>
              <TableCell>
                <Link href={`/clients/${c.id}`} aria-label={`Open ${c.name}`}>
                  <ChevronRight className="size-4 text-muted-foreground" />
                </Link>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
