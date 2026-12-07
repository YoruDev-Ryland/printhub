import { useId, useState, type FormEvent } from 'react';
import { Dialog, ToggleGroup } from 'radix-ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AgentSummary } from '@printhub/shared';
import { endpoints, type NewPrinter } from '../lib/api';
import { queryKeys, useCurrentUser } from '../lib/session';
import { Field, FormError } from './Field';
import {
  DRIVERS,
  PrinterConfigFields,
  SelectField,
  bambuSecretsFromDraft,
  agentTakesStorage,
  configFromDraft,
  draftReady,
  emptyDraft,
  type EditableDriver,
} from './PrinterConfigFields';

export const BUILT_IN_LABEL = 'This server (built-in)';

export const connectedThroughOptions = (agents: readonly AgentSummary[] | undefined) => [
  { value: '', label: BUILT_IN_LABEL },
  ...(agents ?? []).map((a) => ({ value: a.id, label: a.name })),
];

function AddPrinterForm({ onDone }: { onDone: () => void }) {
  const me = useCurrentUser();
  const queryClient = useQueryClient();
  const ownersId = useId();
  const agents = useQuery({ queryKey: queryKeys.agents, queryFn: endpoints.agents });
  const directory = useQuery({ queryKey: queryKeys.directory, queryFn: endpoints.directory });
  const [driver, setDriver] = useState<EditableDriver>('moonraker');
  const [name, setName] = useState('');
  const [draft, setDraft] = useState(emptyDraft);
  const [apiKey, setApiKey] = useState('');
  // null until chosen: then the default follows the agent list as it loads.
  const [agentChoice, setAgentChoice] = useState<string | null>(null);
  const [owners, setOwners] = useState<string[]>([me.id]);

  const onlyAgent = agents.data?.length === 1 ? agents.data[0]!.id : '';
  const agentId = agentChoice ?? onlyAgent;
  const storageChoice = agentTakesStorage(agentId ? (agents.data?.find((a) => a.id === agentId) ?? { canPrint: null }) : null);

  const create = useMutation({
    mutationFn: (body: NewPrinter) => endpoints.createPrinter(body),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.adminPrinters }),
        queryClient.invalidateQueries({ queryKey: queryKeys.printers }),
        queryClient.invalidateQueries({ queryKey: queryKeys.agents }),
      ]);
      onDone();
    },
  });

  const ready = name.trim() !== '' && draftReady(driver, draft) && owners.length > 0;

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!ready || create.isPending) return;
    const key = apiKey.trim();
    const bambu = driver === 'bambu' ? bambuSecretsFromDraft(draft) : null;
    create.mutate({
      name: name.trim(),
      driver,
      config: configFromDraft(driver, storageChoice ? draft : { ...draft, storage: 'auto' }),
      ...(driver === 'moonraker' && key ? { secrets: { apiKey: key } } : {}),
      ...(bambu ? { secrets: bambu } : {}),
      ownerUserIds: owners,
      ...(agentId ? { agentId } : {}),
    });
  }

  function toggleOwner(id: string, on: boolean) {
    setOwners((cur) => (on ? [...cur.filter((x) => x !== id), id] : cur.filter((x) => x !== id)));
  }

  const people = directory.data ?? [{ id: me.id, username: me.username }];

  return (
    <form className="form" onSubmit={submit} noValidate>
      <div className="field">
        <span className="field-label" id={`${ownersId}-driver`}>
          Kind of printer
        </span>
        <ToggleGroup.Root
          type="single"
          className="seg seg-fit"
          aria-labelledby={`${ownersId}-driver`}
          value={driver}
          onValueChange={(v) => {
            if (DRIVERS.some((d) => d.value === v)) setDriver(v as EditableDriver);
          }}
        >
          {DRIVERS.map((d) => (
            <ToggleGroup.Item key={d.value} value={d.value} className="seg-item">
              {d.label}
            </ToggleGroup.Item>
          ))}
        </ToggleGroup.Root>
      </div>
      <Field label="Name" value={name} required autoComplete="off" placeholder="Voron 2.4" onChange={(e) => setName(e.target.value)} />
      <PrinterConfigFields driver={driver} draft={draft} onChange={setDraft} storageChoice={storageChoice} />
      {driver === 'moonraker' && (
        <Field
          label="API key (optional)"
          type="password"
          autoComplete="new-password"
          value={apiKey}
          hint="Only if Moonraker asks for one. It is stored encrypted and only owners can replace it."
          onChange={(e) => setApiKey(e.target.value)}
        />
      )}
      <SelectField
        label="Connected through"
        value={agentId}
        options={connectedThroughOptions(agents.data)}
        onChange={setAgentChoice}
        hint={
          agents.isError
            ? `Couldn’t load agents: ${agents.error.message}`
            : 'The PC that talks to the printer. Use an agent for printers on another network.'
        }
      />
      <fieldset className="field owner-pick">
        <legend className="field-label">Owners</legend>
        <div className="owner-list">
          {people.map((u) => (
            <label key={u.id} className="check">
              <input type="checkbox" checked={owners.includes(u.id)} onChange={(e) => toggleOwner(u.id, e.target.checked)} />
              <span>
                {u.username}
                {u.id === me.id && <span className="person-you"> (you)</span>}
              </span>
            </label>
          ))}
        </div>
        <p className="field-hint">Owners control the printer and decide who else can use it. Pick at least one.</p>
      </fieldset>
      {create.isError && <FormError>{create.error.message}</FormError>}
      <div className="dialog-acts">
        <Dialog.Close className="btn" type="button">
          Cancel
        </Dialog.Close>
        <button type="submit" className="btn btn-primary" disabled={!ready || create.isPending} aria-busy={create.isPending}>
          {create.isPending ? 'Adding…' : 'Add printer'}
        </button>
      </div>
    </form>
  );
}

/** Site admins add a printer: driver, name, connection, API key, where it runs and who owns it. */
export function AddPrinterDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog dialog-wide">
          <Dialog.Title className="dialog-title">Add a printer</Dialog.Title>
          <Dialog.Description className="dialog-text">
            Printhub connects as soon as you add it. You can change all of this later in the printer’s settings.
          </Dialog.Description>
          <div className="dialog-body">
            <AddPrinterForm onDone={() => onOpenChange(false)} />
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
