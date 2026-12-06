/**
 * A `JobScope` that starts the work at once and hands a failure to the caller's
 * handler — what these modules did before a stack owned its background work. For specs of the wiring itself, which care what runs and not who
 * waits for it; `infraLifetime.test.ts` holds the real one.
 */
import type { JobScope } from "@/infrastructure/infraLifetime";

export const inlineJobs: JobScope = {
  run(_label, work, onFailure) {
    void work().catch(onFailure);
  },
};
