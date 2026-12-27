import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { ApiError } from "../lib/api";
import { useRenameHost } from "../lib/queries";
import { useToast } from "./Toast";
import { Button, Dialog, Input } from "./ui";

const HOST_NAME_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function validateHostNameInput(value: string): string | null {
  const name = value.trim();
  if (!name) return "Host name is required.";
  if (name.length > 80) return "Host name must be 80 characters or fewer.";
  if (HOST_NAME_CONTROL_CHARS.test(name)) return "Host name cannot contain control characters or newlines.";
  return null;
}

export function RenameHostDialog({
  host,
  onClose,
}: {
  host: { id: string; name: string } | null;
  onClose: () => void;
}) {
  const renameHost = useRenameHost();
  const toast = useToast();
  const [name, setName] = useState(host?.name ?? "");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!host) return;
    setName(host.name);
    setError(null);
  }, [host?.id, host?.name]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!host) return;
    const validation = validateHostNameInput(name);
    if (validation) {
      setError(validation);
      return;
    }
    const nextName = name.trim();
    if (nextName === host.name) {
      onClose();
      return;
    }
    setError(null);
    try {
      const updated = await renameHost.mutateAsync({ hostId: host.id, name: nextName });
      toast.success("Host renamed", `${host.name} is now ${updated.name}.`);
      onClose();
    } catch (caught) {
      const message = caught instanceof ApiError
        ? caught.message
        : caught instanceof Error
          ? caught.message
          : "The host could not be renamed.";
      setError(message);
      toast.error("Host rename failed", message);
    }
  }

  function closeIfIdle() {
    if (!renameHost.isPending) onClose();
  }

  return (
    <Dialog
      open={host !== null}
      onClose={closeIfIdle}
      onRequestClose={closeIfIdle}
      title="Rename host"
      footer={
        <>
          <Button variant="ghost" onClick={closeIfIdle} disabled={renameHost.isPending}>Cancel</Button>
          <Button
            type="submit"
            form="rename-host-form"
            variant="primary"
            loading={renameHost.isPending}
            disabled={renameHost.isPending}
          >
            Rename host
          </Button>
        </>
      }
    >
      <form id="rename-host-form" onSubmit={(event) => void submit(event)} style={{ display: "grid", gap: 10 }}>
        <div>
          <label className="label" htmlFor="rename-host-name">Host name</label>
          <Input
            id="rename-host-name"
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              if (error) setError(null);
            }}
            placeholder="lxc-media"
            maxLength={80}
            autoComplete="off"
            disabled={renameHost.isPending}
            aria-invalid={error ? true : undefined}
          />
          <div className="help">
            Up to 80 characters. Surrounding whitespace is trimmed; control characters and newlines are not allowed. The host slug and id stay the same.
          </div>
        </div>
        {error ? (
          <div
            role="alert"
            style={{
              padding: "8px 10px",
              borderRadius: 8,
              background: "var(--danger-soft)",
              border: "1px solid color-mix(in oklab, var(--danger) 35%, transparent)",
              color: "var(--danger)",
              fontSize: 12,
            }}
          >
            {error}
          </div>
        ) : null}
      </form>
    </Dialog>
  );
}
