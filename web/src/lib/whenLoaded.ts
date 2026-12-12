import type { Chunk } from "./chunk";
import { recover, remedy } from "./codeRemedy";
import { toast } from "./toast";

/**
 * Does something with code that has no place on screen to wait in. A toast
 * answers the tap until the code arrives, and if it does not, says so and
 * offers another try.
 */
export async function whenLoaded<T>(
  code: Chunk<T>,
  say: { id: string; waiting: string; failed: string },
  act: (code: T) => void,
) {
  const { id } = say;
  if (!code.get()) toast.info(say.waiting, { id, duration: Infinity });
  const loaded = await code.load();
  if (loaded) {
    toast.dismiss(id);
    return act(loaded);
  }
  const failure = code.failure() ?? "offline";
  toast.error(say.failed, {
    id,
    description: remedy[failure].hint,
    action: {
      label: remedy[failure].action,
      onClick: (e) => {
        // The next try takes over this toast, which a press would close.
        e.preventDefault();
        recover(failure, () => void whenLoaded(code, say, act));
      },
    },
  });
}
