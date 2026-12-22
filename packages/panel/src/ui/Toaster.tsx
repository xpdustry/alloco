import { Toast } from "@base-ui/react/toast";

import { cn } from "./cn.ts";
import { Icon, type IconName } from "./Icons.tsx";

type ToastTone = "info" | "success" | "danger";

interface Notice {
  readonly tone: ToastTone;
  readonly count: number;
}

const LIFETIME_MS = 6000;
const manager = Toast.createToastManager<Notice>();
const repeats = new Map<string, number>();

/** A button on the toast, such as a link to where the change can be followed. */
interface ToastAction {
  readonly label: string;
  /** `false` when it could not be done: the toast stays, to try again. */
  readonly onClick: () => boolean | void;
}

/** A keyboard that leaves room for little more than the field hides toasts: show one once it is gone. */
const whenThereIsRoom = (show: () => void) => {
  const root = document.documentElement;
  const cramped = () => root.dataset["keyboard"] === "tight";
  if (!cramped()) return show();
  const watcher = new MutationObserver(() => {
    if (cramped()) return;
    watcher.disconnect();
    show();
  });
  watcher.observe(root, { attributeFilter: ["data-keyboard"] });
};

const add = (tone: ToastTone, title: string, detail?: string, action?: ToastAction) => {
  const id = JSON.stringify([tone, title, detail ?? null]);
  const count = (repeats.get(id) ?? 0) + 1;
  repeats.set(id, count);
  manager.add({
    id,
    title,
    description: detail,
    type: tone,
    priority: tone === "danger" ? "high" : "low",
    data: { tone, count },
    onRemove: () => repeats.delete(id),
    ...(action === undefined
      ? {}
      : {
          // Done once taken: an undone change leaves nothing to say.
          actionProps: {
            children: action.label,
            onClick: () => {
              if (action.onClick() !== false) manager.close(id);
            },
          },
        }),
  });
};

export const toast = (...notice: Parameters<typeof add>) => whenThereIsRoom(() => add(...notice));

const ICONS: Readonly<Record<ToastTone, IconName>> = {
  info: "info",
  success: "check",
  danger: "alert",
};

const TONES: Readonly<Record<ToastTone, string>> = {
  info: "bg-info/10 text-info-foreground",
  success: "bg-success/10 text-success-foreground",
  danger: "bg-destructive/10 text-destructive-foreground",
};

function Notices() {
  const { toasts } = Toast.useToastManager<Notice>();
  return (
    <Toast.Viewport className="toast-viewport">
      {toasts.map((item) => {
        const tone = item.data?.tone ?? "info";
        const count = item.data?.count ?? 1;
        return (
          <Toast.Root key={item.id} toast={item} swipeDirection="right" className="toast-root">
            <Toast.Content className="toast-content flex items-center gap-3 p-3 pr-2">
              <span
                className={cn(
                  "grid size-6 shrink-0 place-items-center rounded-full [&_svg]:size-3.5",
                  TONES[tone],
                )}
              >
                <Icon name={ICONS[tone]} />
              </span>
              <div className="min-w-0 flex-1">
                <Toast.Title className="text-sm leading-5 font-medium wrap-anywhere">
                  {item.title}
                  {count > 1 ? (
                    <span className="ml-1.5 rounded-sm bg-muted px-1 py-px align-middle font-mono text-2xs text-muted-foreground tabular-nums">
                      ×{count}
                    </span>
                  ) : null}
                </Toast.Title>
                <Toast.Description className="mt-0.5 text-xs wrap-anywhere whitespace-pre-line text-muted-foreground" />
                <Toast.Action className="mt-1.5 block rounded-sm text-xs font-medium text-foreground underline-offset-4 focus-ring hover:underline" />
              </div>
              <Toast.Close
                aria-label="Dismiss"
                className="touch-target relative grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground focus-ring hover:bg-accent hover:text-foreground motion-safe:transition-colors pointer-coarse:size-9 [&_svg]:size-3.5"
              >
                <Icon name="close" />
              </Toast.Close>
            </Toast.Content>
          </Toast.Root>
        );
      })}
    </Toast.Viewport>
  );
}

export function Toaster() {
  return (
    <Toast.Provider toastManager={manager} timeout={LIFETIME_MS} limit={3}>
      <Toast.Portal>
        <Notices />
      </Toast.Portal>
    </Toast.Provider>
  );
}
