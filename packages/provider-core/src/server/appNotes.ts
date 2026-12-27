import type * as ProviderAdapter from "./ProviderAdapter.ts";

export type AppNotes = NonNullable<ProviderAdapter.ProviderAdapterTurnInput["appContext"]>;

/** The text of each note a session's history holds, by key. */
export type DeliveredAppNotes = Map<string, string>;

export const unseenAppNotes = (
  notes: AppNotes | undefined,
  delivered: ReadonlyMap<string, string>,
): AppNotes => (notes ?? []).filter((note) => delivered.get(note.key) !== note.text);

export const recordAppNotes = (delivered: DeliveredAppNotes, notes: AppNotes) => {
  for (const note of notes) delivered.set(note.key, note.text);
};

// Notes are written by the app, so they are tagged as external rather than as the user's words.
export const appNotesText = (notes: AppNotes) =>
  notes
    .map((note) => {
      const updatedAt = note.updatedAt === undefined ? "" : ` updated_at="${note.updatedAt}"`;
      return `<external_${note.key}${updatedAt}>${note.text}</external_${note.key}>`;
    })
    .join("\n");

/** A prompt with the notes ahead of the user's words. */
export const withAppNotes = (notes: AppNotes, text: string): string =>
  [appNotesText(notes), text].filter((part) => part !== "").join("\n\n");

/**
 * The note of each kind that a native conversation ends on, for providers whose history keeps a
 * prompt only if its turn completes. Only that one can be left out: once another was sent, even in
 * a prompt or a steer that may have gone unread, going back to it is news again.
 */
export class AppNoteLedger {
  private conversation: string | undefined;
  private readonly delivered: DeliveredAppNotes = new Map();
  /** What the running turn's prompt carries, unless a steer has carried another since. */
  private readonly offered: DeliveredAppNotes = new Map();

  /** The notes a turn's prompt has to carry. Called again for a start that is tried again. */
  begin(conversation: string, notes: AppNotes | undefined): AppNotes {
    if (conversation !== this.conversation) this.forget();
    this.conversation = conversation;
    this.offered.clear();
    const unseen = unseenAppNotes(notes, this.delivered);
    for (const { key } of unseen) this.delivered.delete(key);
    recordAppNotes(this.offered, unseen);
    return unseen;
  }

  /** The notes a steer of the running turn has to carry. The next prompt repeats them. */
  steer(notes: AppNotes | undefined): AppNotes {
    const unseen = unseenAppNotes(notes, new Map([...this.delivered, ...this.offered]));
    for (const { key } of unseen) {
      this.delivered.delete(key);
      this.offered.delete(key);
    }
    return unseen;
  }

  settle(completed: boolean): void {
    if (completed) for (const [key, text] of this.offered) this.delivered.set(key, text);
    this.offered.clear();
  }

  /** The conversation was compacted or rewound, so it may hold none of them. */
  forget(): void {
    this.delivered.clear();
    this.offered.clear();
  }
}
