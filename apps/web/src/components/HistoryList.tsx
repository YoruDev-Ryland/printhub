import { useState } from "react";
import { DropdownMenu } from "radix-ui";
import { useQuery } from "@tanstack/react-query";
import {
  ENDED_STATUSES,
  type EndedStatus,
  type HistoryEntry,
} from "@printhub/shared";
import { EmptyState } from "./EmptyState";
import { FormError } from "./Field";
import { PlannedSwatches } from "./FilamentSwatches";
import { TimelapsePlayer, type PlayerTarget } from "./TimelapsePlayer";
import { ChevronDownIcon } from "./Icons";
import { endpoints, jobPhotoUrl, jobThumbnailUrl } from "../lib/api";
import { formatDuration, formatWeight } from "../lib/files";
import {
  NO_FILTERS,
  OUTCOME_LABEL,
  OUTCOME_TONE,
  endedAgo,
  formatCost,
  hasFilters,
  useAssign,
  useHistory,
  type HistoryFilters,
} from "../lib/history";
import { initials } from "../lib/people";
import { queryKeys } from "../lib/session";

/** The photo taken as the print ended; without one, the slicer's preview. */
function Thumb({ entry }: { entry: HistoryEntry }) {
  const [broken, setBroken] = useState(false);
  const [photoBroken, setPhotoBroken] = useState(false);
  if (entry.hasPhoto && !photoBroken) {
    return (
      <div className="qthumb qthumb-photo">
        <img
          src={jobPhotoUrl(entry.id)}
          alt={`${entry.fileName} as the print ended`}
          loading="lazy"
          onError={() => setPhotoBroken(true)}
        />
      </div>
    );
  }
  if (!entry.hasThumbnail || broken) {
    return (
      <div className="qthumb qthumb-none" aria-hidden="true">
        <span className="ticks" />
      </div>
    );
  }
  return (
    <div className="qthumb">
      <img
        src={jobThumbnailUrl(entry.id)}
        alt={`Preview of ${entry.fileName}`}
        loading="lazy"
        onError={() => setBroken(true)}
      />
    </div>
  );
}

function Who({ entry }: { entry: HistoryEntry }) {
  if (entry.user) {
    return (
      <span className="hrow-who">
        <span className="avatar avatar-sm" aria-hidden="true">
          {initials(entry.user.username)}
        </span>
        {entry.user.username}
      </span>
    );
  }
  if (entry.source === "outside")
    return <span className="hrow-who hrow-outside">Outside Printhub</span>;
  return <span className="hrow-who hrow-outside">—</span>;
}

function AssignMenu({ entry }: { entry: HistoryEntry }) {
  const directory = useQuery({
    queryKey: queryKeys.directory,
    queryFn: endpoints.directory,
  });
  const assign = useAssign();
  const choose = (userId: string | null) =>
    assign.mutate({ id: entry.id, userId });
  return (
    <div className="hrow-assign">
      <DropdownMenu.Root>
        <DropdownMenu.Trigger
          className="btn btn-sm"
          aria-label={`Assign ${entry.fileName}`}
          disabled={assign.isPending}
        >
          Assign
          <ChevronDownIcon size={14} />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content className="menu" align="end" sideOffset={6}>
            {directory.isPending && (
              <div className="menu-note">Loading people…</div>
            )}
            {directory.isError && (
              <div className="menu-note">Couldn’t load people</div>
            )}
            {directory.data?.map((u) => (
              <DropdownMenu.Item
                key={u.id}
                className="menu-item"
                onSelect={() => choose(u.id)}
              >
                {u.username}
              </DropdownMenu.Item>
            ))}
            {entry.user && (
              <DropdownMenu.Item
                className="menu-item"
                onSelect={() => choose(null)}
              >
                Not assigned
              </DropdownMenu.Item>
            )}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      {assign.isError && <p className="hrow-error">{assign.error.message}</p>}
    </div>
  );
}

function Row({
  entry,
  showPrinter,
  onPlay,
}: {
  entry: HistoryEntry;
  showPrinter: boolean;
  onPlay: (t: PlayerTarget) => void;
}) {
  const status = entry.status as EndedStatus;
  const ended = entry.endedAt;
  const video = entry.timelapse?.status === "ready";
  const opens = video || entry.hasPhoto;
  return (
    <li
      className={opens ? "hrow hrow-opens" : "hrow"}
      aria-label={entry.fileName}
    >
      <Thumb entry={entry} />
      <div className="hrow-main">
        {opens ? (
          // Its ::after covers the row, so the whole row opens the print (see .hrow-open).
          <button
            type="button"
            className="hrow-name hrow-open"
            title={entry.fileName}
            aria-label={`${entry.fileName}: ${video ? "watch the timelapse" : "see the photo"}`}
            onClick={() =>
              onPlay({
                jobId: entry.id,
                fileName: entry.fileName,
                canDelete: entry.timelapse?.canDelete ?? false,
                video,
                photo: entry.hasPhoto,
              })
            }
          >
            {entry.fileName}
          </button>
        ) : (
          <span className="hrow-name" title={entry.fileName}>
            {entry.fileName}
          </span>
        )}
        <span className="hrow-sub">
          {showPrinter && (
            <span className="hrow-printer">{entry.printer.name}</span>
          )}
          <Who entry={entry} />
          {video && (
            <span className="hrow-tl">
              <span className="hrow-tl-play" aria-hidden="true" />
              Timelapse
            </span>
          )}
        </span>
      </div>
      <span className={`state state-${OUTCOME_TONE[status]} hrow-outcome`}>
        <span className="dot" aria-hidden="true" />
        {OUTCOME_LABEL[status]}
      </span>
      <div className="hrow-facts">
        <time
          className="hrow-when"
          dateTime={ended ? new Date(ended).toISOString() : undefined}
          title={ended ? new Date(ended).toLocaleString() : undefined}
        >
          {endedAgo(ended)}
        </time>
        <span className="hrow-dur num" aria-label="Duration">
          {formatDuration(entry.durationS)}
        </span>
        <span className="hrow-fil">
          {entry.filaments.length > 0 && (
            <PlannedSwatches filaments={entry.filaments} />
          )}
          <span className="num" aria-label="Filament used">
            {formatWeight(entry.usedG)}
          </span>
        </span>
        <span className="hrow-cost num" aria-label="Cost">
          {formatCost(entry.cost, entry.currency)}
          {entry.cost !== null && entry.costPartial && (
            <span className="hrow-partial" title="Some filaments have no price">
              *
            </span>
          )}
        </span>
      </div>
      {entry.canAssign ? (
        <AssignMenu entry={entry} />
      ) : (
        <span className="hrow-assign" />
      )}
    </li>
  );
}

function ListSkeleton() {
  return (
    <ul className="qlist hlist" aria-busy="true" aria-label="Loading prints">
      {[0, 1, 2, 3].map((i) => (
        <li key={i} className="qrow qrow-skel">
          <span className="skeleton qthumb" />
          <div className="qrow-main">
            <span className="skeleton" />
            <span className="skeleton skeleton-short" />
          </div>
        </li>
      ))}
    </ul>
  );
}

function FilterSelect({
  label,
  value,
  onChange,
  children,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  children: React.ReactNode;
}) {
  return (
    <span className="select-wrap">
      <select
        className="select"
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        {children}
      </select>
      <ChevronDownIcon size={14} />
    </span>
  );
}

/**
 * Past prints, newest first, with filters. A fixed `printerId` drops the printer filter and column
 * (the printer's own History tab).
 */
export function HistoryList({ printerId }: { printerId?: string }) {
  const [picked, setFilters] = useState<HistoryFilters>(NO_FILTERS);
  const [playing, setPlaying] = useState<PlayerTarget | null>(null);
  const filters = printerId ? { ...picked, printerId } : picked;
  const set = (patch: Partial<HistoryFilters>) =>
    setFilters({ ...picked, ...patch });
  const history = useHistory(filters);
  const printers = useQuery({
    queryKey: queryKeys.printers,
    queryFn: endpoints.printers,
    enabled: !printerId,
  });
  const directory = useQuery({
    queryKey: queryKeys.directory,
    queryFn: endpoints.directory,
  });
  const active = hasFilters(filters, Boolean(printerId));

  let body;
  if (history.isPending) {
    body = <ListSkeleton />;
  } else if (history.isError && !history.data) {
    body = (
      <div className="panel panel-pad load-error">
        <FormError>{history.error.message}</FormError>
        <button
          type="button"
          className="btn"
          onClick={() => void history.refetch()}
        >
          Try again
        </button>
      </div>
    );
  } else {
    const entries = history.data!.pages.flatMap((p) => p.entries);
    if (entries.length === 0) {
      body = active ? (
        <EmptyState
          title="No prints match these filters."
          action={
            <button
              type="button"
              className="btn"
              onClick={() => setFilters(NO_FILTERS)}
            >
              Clear filters
            </button>
          }
        />
      ) : (
        <EmptyState title="No prints yet.">
          Finished, failed and cancelled prints show up here.
        </EmptyState>
      );
    } else {
      body = (
        <>
          <ul className="qlist hlist">
            {entries.map((e) => (
              <Row
                key={e.id}
                entry={e}
                showPrinter={!printerId}
                onPlay={setPlaying}
              />
            ))}
          </ul>
          {history.isError && (
            <div className="hlist-more hlist-more-error">
              <FormError>{history.error.message}</FormError>
              <button
                type="button"
                className="btn"
                onClick={() => void history.fetchNextPage()}
              >
                Try again
              </button>
            </div>
          )}
          {history.hasNextPage && !history.isError && (
            <div className="hlist-more">
              <button
                type="button"
                className="btn"
                onClick={() => void history.fetchNextPage()}
                disabled={history.isFetchingNextPage}
                aria-busy={history.isFetchingNextPage}
              >
                Load more
              </button>
            </div>
          )}
        </>
      );
    }
  }

  return (
    <>
      <div className="hfilters" role="group" aria-label="Filters">
        {!printerId && (
          <FilterSelect
            label="Printer"
            value={picked.printerId}
            onChange={(v) => set({ printerId: v })}
          >
            <option value="">All printers</option>
            {printers.data?.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </FilterSelect>
        )}
        <FilterSelect
          label="Person"
          value={picked.userId}
          onChange={(v) => set({ userId: v })}
        >
          <option value="">Everyone</option>
          {directory.data?.map((u) => (
            <option key={u.id} value={u.id}>
              {u.username}
            </option>
          ))}
          <option value="none">Not assigned</option>
        </FilterSelect>
        <FilterSelect
          label="Outcome"
          value={picked.outcome}
          onChange={(v) => set({ outcome: v as EndedStatus | "" })}
        >
          <option value="">All outcomes</option>
          {ENDED_STATUSES.map((s) => (
            <option key={s} value={s}>
              {OUTCOME_LABEL[s]}
            </option>
          ))}
        </FilterSelect>
        <label className="hfilters-date">
          <span>From</span>
          <input
            type="date"
            className="input"
            value={picked.from}
            max={picked.to || undefined}
            onChange={(e) => set({ from: e.target.value })}
          />
        </label>
        <label className="hfilters-date">
          <span>To</span>
          <input
            type="date"
            className="input"
            value={picked.to}
            min={picked.from || undefined}
            onChange={(e) => set({ to: e.target.value })}
          />
        </label>
      </div>
      {body}
      <TimelapsePlayer target={playing} onClose={() => setPlaying(null)} />
    </>
  );
}
