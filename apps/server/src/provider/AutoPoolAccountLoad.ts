import * as Context from "effect/Context";

export function makeAutoPoolAccountLoad() {
  const reservations = new Map<string, string>();
  return {
    reserve: (token: string, account: string) => {
      reservations.set(token, account);
    },
    release: (token: string) => {
      reservations.delete(token);
    },
    count: (account: string, excluding?: string) => {
      let count = 0;
      for (const [token, key] of reservations) {
        if (token !== excluding && key === account) count++;
      }
      return count;
    },
  };
}

/** Running turns per subscription account, shared by every Auto pool that lists the account. */
export class AutoPoolAccountLoad extends Context.Reference<
  ReturnType<typeof makeAutoPoolAccountLoad>
>("t3/provider/AutoPoolAccountLoad", { defaultValue: makeAutoPoolAccountLoad }) {}
