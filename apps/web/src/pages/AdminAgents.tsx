import { useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Dialog, Tabs, Tooltip } from 'radix-ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AgentSummary } from '@printhub/shared';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EmptyState } from '../components/EmptyState';
import { Field, FormError } from '../components/Field';
import { AlertIcon, CheckIcon, CopyIcon } from '../components/Icons';
import { endpoints } from '../lib/api';
import { copyText } from '../lib/clipboard';
import { queryKeys } from '../lib/session';

/** How often the list re-reads agent status. */
const POLL_MS = 5_000;

const relFmt = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' });

/** "just now", "4 min. ago", "yesterday", then a date. */
export function lastSeen(iso: string | null, now = Date.now()): string {
  if (!iso) return '—';
  const s = Math.round((new Date(iso).getTime() - now) / 1000);
  if (s > -45) return 'just now';
  if (s > -3600) return relFmt.format(Math.round(s / 60), 'minute');
  if (s > -86_400) return relFmt.format(Math.round(s / 3600), 'hour');
  if (s > -7 * 86_400) return relFmt.format(Math.round(s / 86_400), 'day');
  return new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' });
}

function AgentStatus({ agent }: { agent: AgentSummary }) {
  // Offline with printers waiting on it needs someone; an idle spare doesn't.
  const [label, tone] = agent.connected
    ? ['Connected', 'ok']
    : agent.lastSeenAt === null
      ? ['Never connected', 'mute']
      : ['Offline', agent.printerCount > 0 ? 'fault' : 'mute'];
  return (
    <span className={`state state-${tone}`}>
      <span className="dot" aria-hidden="true" />
      {label}
    </span>
  );
}

/**
 * The version, and below it how updating stands: running, failed (with why), the button for a newer release, or
 * a note that this agent predates self-updating.
 */
function AgentVersion({ agent, onError }: { agent: AgentSummary; onError: (m: string | null) => void }) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const update = useMutation({
    mutationFn: (force: boolean) => endpoints.updateAgent(agent.id, force),
    onMutate: () => onError(null),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: queryKeys.agents }),
    onError: (e) => onError(e.message),
  });
  const u = agent.update;
  let below: ReactNode = null;
  if (u?.state === 'updating' || update.isPending) {
    below = <span className="cell-note" role="status">Updating to {u?.version ?? agent.updateTo}…</span>;
  } else if (agent.updateTo && agent.connected) {
    below = (
      <>
        <button
          type="button"
          className="btn btn-sm agent-update-btn"
          onClick={() => (agent.busyPrinters > 0 ? setConfirming(true) : update.mutate(false))}
          aria-label={`Update ${agent.name} to ${agent.updateTo}`}
        >
          Update to {agent.updateTo}
        </button>
        <ConfirmDialog
          open={confirming}
          onOpenChange={setConfirming}
          title={`Update ${agent.name} while printing?`}
          description={`${agent.busyPrinters === 1 ? 'A printer on it is' : `${agent.busyPrinters} printers on it are`} printing, paused or in an error. The print goes on, but the agent restarts: its status and camera stop for a few seconds. With Auto-update on, it updates by itself once the printers are idle.`}
          confirmLabel="Update now"
          onConfirm={() => update.mutate(true)}
        />
      </>
    );
  } else if (u?.state === 'failed') {
    below = (
      <span className="cell-note agent-update-failed">
        Update to {u.version} failed: {u.error ?? 'unknown error'}
      </span>
    );
  } else if (agent.connected && agent.canUpdate === false) {
    below = <span className="cell-note">Run the latest setup on this PC once to turn on updates from here</span>;
  }
  return (
    <div className="agent-version">
      <span className="mono">{agent.version ?? '—'}</span>
      {below}
    </div>
  );
}

function AutoUpdate({ agent, onError }: { agent: AgentSummary; onError: (m: string | null) => void }) {
  const queryClient = useQueryClient();
  const set = useMutation({
    mutationFn: (on: boolean) => endpoints.setAgentAutoUpdate(agent.id, on),
    onMutate: () => onError(null),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: queryKeys.agents }),
    onError: (e) => onError(e.message),
  });
  const checked = set.isPending ? set.variables : agent.autoUpdate;
  return (
    <label className="check check-inline" title="Installs new releases by itself once none of its printers is printing">
      <input type="checkbox" checked={checked} disabled={set.isPending} onChange={(e) => set.mutate(e.target.checked)} />
      <span className="check-text">Auto-update</span>
    </label>
  );
}

/* ---------- install steps ---------- */

/** Single-quoted for PowerShell: ' doubles. */
const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;
/** Single-quoted for sh: ' becomes '\''. */
const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

type Os = 'windows' | 'linux' | 'macos';

export function installCommand(os: Os, hub: string, key: string, name: string): string {
  if (os === 'windows') {
    return [
      `.\\printhub-agent.exe install --hub ${hub} --key ${key} --name ${psQuote(name)}`,
    ].join('\n');
  }
  const zip = os === 'linux' ? 'printhub-agent-linux-x64.zip' : 'printhub-agent-macos-arm64.zip';
  return [
    `unzip ${zip} -d printhub-agent && cd printhub-agent`,
    `sudo ./printhub-agent install --hub ${hub} --key ${key} --name ${shQuote(name)}`,
  ].join('\n');
}

const OS_STEPS: Record<Os, { label: string; steps: string[] }> = {
  windows: {
    label: 'Windows',
    steps: [
      'Download printhub-agent-windows-x64-setup.exe from the project’s GitHub Releases and run it. If Windows says it protected your PC, choose More info, then Run anyway.',
      'When the setup asks, paste this hub’s address and the agent key above. Or, without the setup: extract printhub-agent-windows-x64.zip, open PowerShell with Run as administrator in that folder, and run:',
    ],
  },
  linux: {
    label: 'Linux',
    steps: [
      'Download printhub-agent-linux-x64.zip from the project’s GitHub Releases (printhub-agent-linux-arm64.zip for a Raspberry Pi 4/5 on a 64-bit OS; change the command to match).',
      'In a terminal in the download folder, run:',
    ],
  },
  macos: {
    label: 'macOS',
    steps: [
      'Download printhub-agent-macos-arm64.zip from the project’s GitHub Releases (printhub-agent-macos-x64.zip on an Intel Mac; change the command to match).',
      'Extract it in Terminal, not Finder, so the agent isn’t quarantined. In the download folder, run:',
    ],
  },
};

/**
 * Copies a command. Its scratch textarea goes next to the button, inside the dialog (see copyText). If copying
 * fails (plain HTTP, browser refusal) the command text is selected instead, ready for Ctrl+C.
 */
function CopyButton({ text, label, selectOnFail }: { text: string; label: string; selectOnFail: () => HTMLElement | null }) {
  const [state, setState] = useState<'yes' | 'failed' | null>(null);
  const ref = useRef<HTMLButtonElement>(null);
  async function copy() {
    const ok = await copyText(text, { container: ref.current?.parentElement });
    if (!ok) {
      const node = selectOnFail();
      const sel = window.getSelection();
      if (node && sel) {
        const range = document.createRange();
        range.selectNodeContents(node);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }
    setState(ok ? 'yes' : 'failed');
  }
  return (
    <>
      <button ref={ref} type="button" className="btn btn-sm" aria-label={label} onClick={() => void copy()}>
        {state === 'yes' ? <CheckIcon /> : <CopyIcon />}
        {state === 'yes' ? 'Copied' : 'Copy'}
      </button>
      <span className="sr-only" aria-live="polite">
        {state === 'yes' ? 'Copied' : ''}
      </span>
      {state === 'failed' && (
        <p className="cmd-hint" role="status">
          Couldn’t copy automatically. The command is selected: press Ctrl+C (⌘C on a Mac).
        </p>
      )}
    </>
  );
}

function CommandBlock({ cmd, label }: { cmd: string; label: string }) {
  const codeRef = useRef<HTMLElement>(null);
  return (
    <div className="cmd">
      <pre className="cmd-text mono">
        <code ref={codeRef}>{cmd}</code>
      </pre>
      <CopyButton text={cmd} label={label} selectOnFail={() => codeRef.current} />
    </div>
  );
}

/** The key, shown once, and the install command per OS with that key and this hub's address. */
function KeyReveal({ agentName, agentKey }: { agentName: string; agentKey: string }) {
  const keyId = useId();
  const keyRef = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null);
  // The browser's origin is how people reach this hub; behind a TLS proxy it is the https address.
  const hub = window.location.origin;
  return (
    <div className="key-reveal">
      <div className="field">
        <label className="field-label" htmlFor={keyId}>
          Agent key
        </label>
        <div className="copy-row">
          <input
            id={keyId}
            ref={keyRef}
            className="input mono"
            readOnly
            value={agentKey}
            onFocus={(e) => e.currentTarget.select()}
          />
          <button
            type="button"
            className="btn"
            onClick={() => void copyText(agentKey, { input: keyRef.current }).then((ok) => setCopied(ok ? 'yes' : 'failed'))}
          >
            {copied === 'yes' ? <CheckIcon /> : <CopyIcon />}
            {copied === 'yes' ? 'Copied' : 'Copy'}
          </button>
        </div>
        <p className="key-once" role="note">
          <AlertIcon />
          <span>
            {copied === 'failed'
              ? 'Couldn’t copy automatically. Select the key and copy it.'
              : 'Shown once. Printhub keeps only a hash, so copy it now. If it’s lost, rotate the key.'}
          </span>
        </p>
      </div>
      <Tabs.Root defaultValue="windows" className="os-tabs">
        <Tabs.List className="seg" aria-label="Operating system of the PC">
          {(Object.keys(OS_STEPS) as Os[]).map((os) => (
            <Tabs.Trigger key={os} value={os} className="seg-item">
              {OS_STEPS[os].label}
            </Tabs.Trigger>
          ))}
        </Tabs.List>
        {(Object.keys(OS_STEPS) as Os[]).map((os) => {
          const cmd = installCommand(os, hub, agentKey, agentName);
          return (
            <Tabs.Content key={os} value={os} className="os-pane">
              {os === 'windows' && (
                <div className="hub-address">
                  <span className="field-label">This hub’s address</span>
                  <CommandBlock cmd={hub} label="Copy this hub’s address" />
                </div>
              )}
              <ol className="steps">
                {OS_STEPS[os].steps.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ol>
              <CommandBlock cmd={cmd} label={`Copy the ${OS_STEPS[os].label} command`} />
              <p className="field-hint">
                Installing needs administrator or root rights. Within a few seconds the agent shows as connected here.
              </p>
            </Tabs.Content>
          );
        })}
      </Tabs.Root>
    </div>
  );
}

function AddAgentForm({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const create = useMutation({
    mutationFn: (n: string) => endpoints.createAgent(n),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: queryKeys.agents }),
  });

  if (create.data) {
    const created = create.data;
    return (
      <>
        <Dialog.Title className="dialog-title">Install {created.agent.name}</Dialog.Title>
        <Dialog.Description className="dialog-text">
          Run the agent on the PC next to the printers. It connects out to this hub; nothing needs to reach it.
        </Dialog.Description>
        <div className="dialog-body">
          <KeyReveal agentName={created.agent.name} agentKey={created.key} />
        </div>
        <div className="dialog-acts">
          <button type="button" className="btn btn-primary" onClick={onClose}>
            Done
          </button>
        </div>
      </>
    );
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (name.trim() && !create.isPending) create.mutate(name.trim());
  }

  return (
    <>
      <Dialog.Title className="dialog-title">Add an agent</Dialog.Title>
      <Dialog.Description className="dialog-text">
        An agent is a PC on the same network as some printers. Name it after the PC.
      </Dialog.Description>
      <form className="form dialog-body" onSubmit={submit}>
        <Field label="Name" value={name} autoComplete="off" placeholder="Workshop PC" onChange={(e) => setName(e.target.value)} />
        {create.isError && <FormError>{create.error.message}</FormError>}
        <div className="dialog-acts">
          <Dialog.Close className="btn" type="button">
            Cancel
          </Dialog.Close>
          <button type="submit" className="btn btn-primary" disabled={!name.trim() || create.isPending} aria-busy={create.isPending}>
            {create.isPending ? 'Creating…' : 'Create agent'}
          </button>
        </div>
      </form>
    </>
  );
}

/** A modal that holds a freshly issued key. Its content unmounts on close, and the key with it. */
function KeyDialog({ open, onOpenChange, children }: { open: boolean; onOpenChange: (o: boolean) => void; children: ReactNode }) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content
          className="dialog dialog-wide"
          // Clicking outside or pressing Escape would throw away a key shown only once: close with Done (or Cancel).
          onPointerDownOutside={(e) => e.preventDefault()}
          onEscapeKeyDown={(e) => e.preventDefault()}
        >
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function AgentRow({ agent, onError }: { agent: AgentSummary; onError: (m: string | null) => void }) {
  const queryClient = useQueryClient();
  const [confirm, setConfirm] = useState<'rotate' | 'remove' | null>(null);
  const refresh = () => queryClient.invalidateQueries({ queryKey: queryKeys.agents });
  const rotate = useMutation({
    mutationFn: () => endpoints.rotateAgentKey(agent.id),
    onMutate: () => onError(null),
    onSuccess: () => void refresh(),
    onError: (e) => onError(e.message),
  });
  const remove = useMutation({
    mutationFn: () => endpoints.deleteAgent(agent.id),
    onMutate: () => onError(null),
    onSuccess: refresh,
    onError: (e) => onError(e.message),
  });
  const assigned = agent.printerCount > 0;
  const busy = rotate.isPending || remove.isPending;

  const removeBtn = (
    <button
      type="button"
      className="btn btn-sm btn-ghost"
      disabled={assigned || busy}
      aria-label={`Remove ${agent.name}`}
      onClick={() => setConfirm('remove')}
    >
      Remove
    </button>
  );

  return (
    <tr aria-busy={busy || undefined}>
      <td>
        <span className="person-name">{agent.name}</span>
      </td>
      <td>
        <AgentStatus agent={agent} />
      </td>
      <td className="col-joined num">{agent.connected ? 'now' : lastSeen(agent.lastSeenAt)}</td>
      <td className="col-meta">
        <AgentVersion agent={agent} onError={onError} />
      </td>
      <td className="col-meta mono">{agent.platform ?? '—'}</td>
      <td className="num col-count">
        {agent.printerCount}
        <span className="phone-only"> {agent.printerCount === 1 ? 'printer' : 'printers'}</span>
      </td>
      <td className="col-act">
        <div className="row-acts">
          <AutoUpdate agent={agent} onError={onError} />
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy}
            aria-label={`Rotate key for ${agent.name}`}
            onClick={() => setConfirm('rotate')}
          >
            Rotate key
          </button>
          {assigned ? (
            <Tooltip.Root>
              <Tooltip.Trigger asChild>
                <span className="disabled-wrap" tabIndex={0}>
                  {removeBtn}
                </span>
              </Tooltip.Trigger>
              <Tooltip.Portal>
                <Tooltip.Content className="tooltip" side="top" sideOffset={6}>
                  {agent.printerCount === 1 ? 'Move or delete its printer first' : `Move or delete its ${agent.printerCount} printers first`}
                </Tooltip.Content>
              </Tooltip.Portal>
            </Tooltip.Root>
          ) : (
            removeBtn
          )}
        </div>
        <ConfirmDialog
          open={confirm === 'rotate'}
          onOpenChange={(o) => setConfirm(o ? 'rotate' : null)}
          title={`Rotate the key for ${agent.name}?`}
          description="The current key stops working now and the agent disconnects. Run install again on that PC with the new key."
          confirmLabel="Rotate key"
          onConfirm={() => rotate.mutate()}
        />
        <ConfirmDialog
          open={confirm === 'remove'}
          onOpenChange={(o) => setConfirm(o ? 'remove' : null)}
          title={`Remove ${agent.name}?`}
          description="Its key stops working now. Uninstall the agent from that PC as well."
          confirmLabel="Remove agent"
          onConfirm={() => remove.mutate()}
        />
        <KeyDialog open={rotate.isSuccess} onOpenChange={(o) => !o && rotate.reset()}>
          <Dialog.Title className="dialog-title">New key for {agent.name}</Dialog.Title>
          <Dialog.Description className="dialog-text">
            Run install again on that PC with this key. The agent stays offline until you do.
          </Dialog.Description>
          <div className="dialog-body">{rotate.data && <KeyReveal agentName={agent.name} agentKey={rotate.data.key} />}</div>
          <div className="dialog-acts">
            <Dialog.Close className="btn btn-primary">Done</Dialog.Close>
          </div>
        </KeyDialog>
      </td>
    </tr>
  );
}

/** /settings/agents: the PCs that run printers on other networks. */
export function AdminAgents() {
  const agents = useQuery({ queryKey: queryKeys.agents, queryFn: endpoints.agents, refetchInterval: POLL_MS });
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <>
      <div className="tab-head tab-head-row">
        <div>
          <h2 className="tab-title">Agents</h2>
          <p className="page-lede">
            A small program on a PC next to the printers. It connects out to this hub, so the printers don’t need to be
            on your tailnet.
          </p>
        </div>
        <button type="button" className="btn btn-primary" onClick={() => setAdding(true)}>
          Add agent
        </button>
      </div>
      <section className="panel" aria-label="Agents">
        {agents.isPending && (
          <div className="panel-pad skeleton-stack" aria-busy="true" aria-label="Loading agents">
            <span className="skeleton" />
            <span className="skeleton skeleton-short" />
          </div>
        )}
        {agents.isError && !agents.data && (
          <div className="panel-pad load-error">
            <FormError>{agents.error.message}</FormError>
            <button type="button" className="btn" onClick={() => void agents.refetch()}>
              Try again
            </button>
          </div>
        )}
        {agents.data && agents.data.length === 0 && (
          <EmptyState title="No agents yet">
            Printers on this server’s own network don’t need one. Add an agent for a PC at another site.
          </EmptyState>
        )}
        {agents.data && agents.data.length > 0 && (
          <>
            {agents.isError && (
              <div className="panel-pad panel-pad-tight">
                <FormError>Status may be out of date: {agents.error.message}</FormError>
              </div>
            )}
            {error && (
              <div className="panel-pad panel-pad-tight">
                <FormError>{error}</FormError>
              </div>
            )}
            <table className="dtable">
              <thead>
                <tr>
                  <th scope="col">Agent</th>
                  <th scope="col">Status</th>
                  <th scope="col" className="col-joined">
                    Last seen
                  </th>
                  <th scope="col" className="col-meta">
                    Version
                  </th>
                  <th scope="col" className="col-meta">
                    Platform
                  </th>
                  <th scope="col" className="col-count">
                    Printers
                  </th>
                  <th scope="col" className="col-act">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {agents.data.map((a) => (
                  <AgentRow key={a.id} agent={a} onError={setError} />
                ))}
              </tbody>
            </table>
          </>
        )}
      </section>
      <KeyDialog open={adding} onOpenChange={setAdding}>
        <AddAgentForm onClose={() => setAdding(false)} />
      </KeyDialog>
    </>
  );
}
