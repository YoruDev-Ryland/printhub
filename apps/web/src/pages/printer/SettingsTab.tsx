import { useId, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { can, type PrinterConfigView } from "@printhub/shared";
import {
  BUILT_IN_LABEL,
  connectedThroughOptions,
} from "../../components/AddPrinterDialog";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { EmptyState } from "../../components/EmptyState";
import { Field, FormError } from "../../components/Field";
import {
  PrinterConfigFields,
  SelectField,
  bambuSecretsFromDraft,
  agentTakesStorage,
  configFromDraft,
  configWithDefaults,
  draftFromConfig,
  draftReady,
  type ConfigDraft,
} from "../../components/PrinterConfigFields";
import { ApiError, endpoints, type PrinterPatch } from "../../lib/api";
import { queryKeys, useCurrentUser } from "../../lib/session";
import { printerPath, usePrinter } from "../PrinterDetail";
import { ApprovalSettings } from "./ApprovalSettings";
import { DiscordSettings } from "./DiscordSettings";
import { PricesSettings } from "./PricesSettings";
import { TimelapseSettings } from "./TimelapseSettings";

/** Drivers whose secrets this form knows about, by key. */
const SECRET_FIELDS: Record<string, { key: string; label: string }[]> = {
  moonraker: [{ key: "apiKey", label: "API key" }],
};

/** JSON with object keys sorted, so key order never makes a config look changed. */
const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(
          Object.entries(x as Record<string, unknown>).sort(([a], [b]) =>
            a.localeCompare(b),
          ),
        )
      : x,
  );
const sameJson = (a: unknown, b: unknown) => canonical(a) === canonical(b);

function SecretRow({
  label,
  isSet,
  value,
  onChange,
  disabled,
}: {
  label: string;
  isSet: boolean;
  value: string | null;
  onChange: (v: string | null) => void;
  disabled?: boolean;
}) {
  const id = useId();
  if (value === null) {
    return (
      <div className="secret-row">
        <span className="secret-state">
          {label} · {isSet ? "Set" : "Not set"}
        </span>
        <button
          type="button"
          className="btn btn-sm"
          disabled={disabled}
          onClick={() => onChange("")}
        >
          {isSet ? "Replace" : "Add"}
        </button>
      </div>
    );
  }
  return (
    <div className="secret-row secret-edit">
      <div className="field">
        <label className="field-label" htmlFor={id}>
          New {label}
        </label>
        <input
          id={id}
          className="input"
          type="password"
          autoComplete="new-password"
          autoFocus
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
        />
      </div>
      <button
        type="button"
        className="btn btn-sm btn-ghost"
        disabled={disabled}
        onClick={() => onChange(null)}
      >
        Keep current
      </button>
    </div>
  );
}

function SettingsForm({
  printerId,
  view,
  canManage,
  detectedModel,
  hasCamera,
  readOnly,
}: {
  printerId: string;
  view: PrinterConfigView;
  canManage: boolean;
  /** What the printer itself reports, shown as the model field's placeholder. */
  detectedModel: string | null;
  hasCamera: boolean | null;
  /** The printer takes no commands (a Bambu without Developer Mode): say what that means and how to change it. */
  readOnly: boolean;
}) {
  const me = useCurrentUser();
  // Moving a printer hands its secrets to another agent: the server allows it only to a site admin who also
  // manages the printer, so only they get the picker.
  const canMove = me.isAdmin && canManage;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const agents = useQuery({
    queryKey: queryKeys.agents,
    queryFn: endpoints.agents,
    enabled: canMove,
  });
  const [name, setName] = useState(view.name);
  const [model, setModel] = useState(view.model ?? "");
  const [draft, setDraft] = useState<ConfigDraft>(() =>
    draftFromConfig(view.config),
  );
  const [agentId, setAgentId] = useState(view.agent?.id ?? "");
  // null = keep the stored value (never shown); a string = the replacement being typed.
  const [secrets, setSecrets] = useState<Record<string, string | null>>({});
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [saved, setSaved] = useState(false);

  const secretFields = SECRET_FIELDS[view.driver] ?? [];
  const config = configFromDraft(view.driver, draft, view.config);
  const patch: PrinterPatch = {};
  if (name.trim() !== view.name) patch.name = name.trim();
  // Empty = automatic: the printer's own report is used.
  const modelValue = model.trim() || null;
  if (modelValue !== view.model) patch.model = modelValue;
  // Against the stored config with the schema defaults applied: a stored config without `port` or `tls`
  // must not look changed just because the form shows (and would send) their defaults.
  if (
    !sameJson(
      configWithDefaults(view.driver, config),
      configWithDefaults(view.driver, view.config),
    )
  )
    patch.config = config;
  if (canMove && agentId !== (view.agent?.id ?? ""))
    patch.agentId = agentId || null;
  const newSecrets: Record<string, string> =
    view.driver === "bambu"
      ? (bambuSecretsFromDraft(draft) ?? {})
      : Object.fromEntries(
          Object.entries(secrets).filter(
            (e): e is [string, string] => e[1] !== null && e[1].trim() !== "",
          ),
        );
  const dirty =
    Object.keys(patch).length > 0 || Object.keys(newSecrets).length > 0;
  const ready = name.trim() !== "" && draftReady(view.driver, draft, "edit");

  const save = useMutation({
    mutationFn: async () => {
      if (Object.keys(patch).length > 0)
        await endpoints.updatePrinter(printerId, patch);
      // Secrets are written as a whole; this form only knows the driver's one secret.
      if (Object.keys(newSecrets).length > 0)
        await endpoints.setSecrets(printerId, newSecrets);
    },
    onMutate: () => setSaved(false),
    onSuccess: async () => {
      setSecrets({});
      setDraft((d) => ({ ...d, serial: "", accessCode: "" }));
      setSaved(true);
      // A rename publishes no live event: re-read the summaries so the header and the fleet show it.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.printers }),
        queryClient.invalidateQueries({ queryKey: queryKeys.adminPrinters }),
        queryClient.invalidateQueries({ queryKey: queryKeys.agents }),
      ]);
    },
  });

  const remove = useMutation({
    mutationFn: () => endpoints.deletePrinter(printerId),
    onSuccess: async () => {
      // Leave first, so this page never re-reads a printer that is gone.
      queryClient.removeQueries({
        queryKey: queryKeys.printerConfig(printerId),
      });
      await navigate("/printers", { replace: true });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.printers }),
        queryClient.invalidateQueries({ queryKey: queryKeys.adminPrinters }),
        queryClient.invalidateQueries({ queryKey: queryKeys.agents }),
      ]);
    },
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    if (dirty && ready && !save.isPending) save.mutate();
  }

  const busy = save.isPending;
  return (
    <div className="set-layout">
      <div className="set-col">
        <p className="set-cap">
          <b>This printer</b> How Printhub reaches it. Saving reconnects it.
        </p>
        <form className="settings-form" onSubmit={submit} noValidate>
          <section
            className="panel panel-pad settings-section"
            aria-labelledby="set-general"
          >
            <h3 className="panel-title" id="set-general">
              General
            </h3>
            <Field
              label="Name"
              value={name}
              disabled={busy}
              required
              autoComplete="off"
              onChange={(e) => setName(e.target.value)}
            />
            <Field
              label="Printer model (as your slicer names it)"
              value={model}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
              placeholder={detectedModel ?? undefined}
              hint={
                detectedModel
                  ? "Leave it empty to use what the printer reports. Printhub checks files against it before they print."
                  : "The printer doesn’t report its model. Printhub checks files against this before they print."
              }
              onChange={(e) => setModel(e.target.value)}
            />
          </section>

          <section
            className="panel panel-pad settings-section"
            aria-labelledby="set-conn"
          >
            <h3 className="panel-title" id="set-conn">
              Connection
            </h3>
            {canMove ? (
              <SelectField
                label="Connected through"
                value={agentId}
                options={connectedThroughOptions(
                  // Keep the current agent listed even before (or if) the agent list loads.
                  agents.data ??
                    (view.agent
                      ? [
                          {
                            ...view.agent,
                            connected: false,
                            lastSeenAt: null,
                            version: null,
                            platform: null,
                            printerCount: 0,
                            canUpdate: null,
                            autoUpdate: true,
                            updateTo: null,
                            update: null,
                            busyPrinters: 0,
                          },
                        ]
                      : []),
                )}
                disabled={busy}
                onChange={setAgentId}
                hint="The PC that talks to the printer. Moving it reconnects the printer."
              />
            ) : (
              <div className="field">
                <span className="field-label">Connected through</span>
                <p className="readonly-value">
                  {view.agent ? view.agent.name : BUILT_IN_LABEL}
                </p>
                <p className="field-hint">
                  Only a site admin who owns this printer can move it to another
                  PC.
                </p>
              </div>
            )}
            <PrinterConfigFields
              driver={view.driver}
              draft={draft}
              onChange={setDraft}
              disabled={busy}
              secrets="replace"
              storageChoice={agentTakesStorage(
                agentId === (view.agent?.id ?? "")
                  ? view.agent
                  : (agents.data?.find((a) => a.id === agentId) ??
                      (agentId ? { canPrint: null } : null)),
              )}
            />
            {secretFields.map((f) => (
              <SecretRow
                key={f.key}
                label={f.label}
                isSet={view.secretKeys.includes(f.key)}
                value={secrets[f.key] ?? null}
                disabled={busy}
                onChange={(v) => setSecrets((s) => ({ ...s, [f.key]: v }))}
              />
            ))}
          </section>

          <div className="panel settings-save">
            {save.isError && <FormError>{save.error.message}</FormError>}
            <div className="settings-save-row">
              <span className="field-hint" aria-live="polite">
                {dirty
                  ? "Unsaved changes."
                  : saved
                    ? "Saved."
                    : "No changes to save."}
              </span>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={!dirty || !ready || busy}
                aria-busy={busy}
              >
                {busy ? "Saving…" : "Save changes"}
              </button>
            </div>
          </div>
        </form>

        {readOnly && (
          <section
            className="panel panel-pad settings-section"
            aria-labelledby="set-readonly"
          >
            <h3 className="panel-title" id="set-readonly">
              Control from Printhub
            </h3>
            <p className="field-hint">
              This printer is connected read-only. Printhub shows its status,
              camera, filament and temperatures, keeps its print history and
              statistics, records timelapses, tracks maintenance and sends
              notifications.
            </p>
            <p className="field-hint">
              To also start, pause and cancel prints and change temperatures
              from here, turn on <b>Developer Mode</b> on the printer’s screen
              (Settings, then LAN Only Mode). Developer Mode needs LAN Only
              Mode, which cuts the printer off from Bambu Handy and the cloud,
              so leave it off if you rely on them.
            </p>
          </section>
        )}
      </div>

      <div className="set-col set-col-side">
        <p className="set-cap">
          <b>How it’s used</b> These save as you change them.
        </p>
        <ApprovalSettings printerId={printerId} view={view} />
        <TimelapseSettings
          printerId={printerId}
          view={view}
          hasCamera={hasCamera}
        />
        <DiscordSettings printerId={printerId} view={view} />
        <PricesSettings printerId={printerId} />
      </div>
      {me.isAdmin && (
        <section
          className="panel panel-pad danger-zone set-danger"
          aria-labelledby="set-danger"
        >
          <div>
            <h3 className="panel-title" id="set-danger">
              Delete this printer
            </h3>
            <p className="panel-text">
              Removes it, its settings and everyone’s access. This can’t be
              undone.
            </p>
            {remove.isError && <FormError>{remove.error.message}</FormError>}
          </div>
          <button
            type="button"
            className="btn btn-danger-quiet"
            disabled={remove.isPending}
            onClick={() => setConfirmDelete(true)}
          >
            {remove.isPending ? "Deleting…" : "Delete printer…"}
          </button>
          <ConfirmDialog
            open={confirmDelete}
            onOpenChange={setConfirmDelete}
            title={`Delete ${view.name}?`}
            description="The printer disappears for everyone, with its settings and access list."
            requireText={view.name}
            confirmLabel="Delete printer"
            onConfirm={() => remove.mutate()}
          />
        </section>
      )}
    </div>
  );
}

/** The Settings tab of a printer page (owners): name, connection, secrets, and for admins the agent and delete. */
export function SettingsTab() {
  const { printer, snapshot } = usePrinter();
  const allowed = can(printer.grant, "manage");
  const view = useQuery({
    queryKey: queryKeys.printerConfig(printer.id),
    queryFn: () => endpoints.printerConfig(printer.id),
    enabled: allowed,
    retry: false,
    // The form edits a copy; a background refetch must not reset it mid-edit.
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });

  const forbidden =
    !allowed ||
    (view.error instanceof ApiError &&
      (view.error.status === 403 || view.error.status === 404));
  if (forbidden) {
    const notFound =
      view.error instanceof ApiError && view.error.status === 404;
    return (
      <EmptyState
        title={
          notFound
            ? "Printer not found"
            : "Only owners can change this printer’s settings"
        }
        action={
          <Link to={printerPath(printer.id)} className="btn">
            Back to {printer.name}
          </Link>
        }
      >
        {notFound
          ? "It may have been removed, or it hasn’t been shared with you."
          : "Ask one of its owners if something needs changing."}
      </EmptyState>
    );
  }

  return (
    <>
      <div className="tab-head">
        <h2 className="tab-title">Settings</h2>
        <p className="page-lede">
          This printer’s connection, and how Printhub uses it.
        </p>
      </div>
      {view.isPending && (
        <div
          className="panel panel-pad skeleton-stack settings-form"
          aria-busy="true"
          aria-label="Loading settings"
        >
          <span className="skeleton" />
          <span className="skeleton" />
          <span className="skeleton skeleton-short" />
        </div>
      )}
      {view.isError && (
        <div className="panel panel-pad load-error settings-form">
          <FormError>{view.error.message}</FormError>
          <button
            type="button"
            className="btn"
            onClick={() => void view.refetch()}
          >
            Try again
          </button>
        </div>
      )}
      {/* After a save the config is re-read; the form then compares against what the server stored. */}
      {view.data && (
        <SettingsForm
          printerId={printer.id}
          view={view.data}
          canManage={allowed}
          detectedModel={snapshot?.info.model ?? null}
          hasCamera={
            !snapshot || snapshot.state === "offline"
              ? null
              : snapshot.capabilities.cameras.length > 0
          }
          readOnly={Boolean(snapshot?.capabilities.readOnlyReason)}
        />
      )}
    </>
  );
}
