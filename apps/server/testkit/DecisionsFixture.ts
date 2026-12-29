import type * as HttpClientRequest from "effect/http/HttpClientRequest";

interface DecisionsBody {
  readonly model: string;
  readonly input: string;
  readonly questions: ReadonlyArray<{
    readonly type: "choice" | "predicate";
    readonly name: string;
    readonly instructions: string;
    readonly choices?: ReadonlyArray<{ readonly value: string; readonly description: string }>;
  }>;
}

type ChoiceName = "viewport_action" | "thread" | "model" | "speed" | "effort";

/** What a request asks for: a choice by its value, or by words of its description. */
export interface SpokenMeaning extends Partial<
  Record<ChoiceName, string | readonly [meant: string, confidence: number]>
> {
  /** How likely it is that the agent has something to do. */
  readonly work?: number;
  readonly confidence?: number;
}

export const readDecisionsBody = ({ body }: HttpClientRequest.HttpClientRequest): DecisionsBody => {
  if (body._tag !== "Uint8Array") throw new Error("Nothing was sent to OpenAI.");
  return JSON.parse(new TextDecoder().decode(body.body)) as DecisionsBody;
};

/** What the user said, as OpenAI was told. */
export const readSaid = (request: HttpClientRequest.HttpClientRequest): string =>
  JSON.parse(readDecisionsBody(request).input.split("(from speech recognition): ")[1]!) as string;

/** Answers every question as OpenAI documents it, and what `meaning` leaves out with nothing. */
export const answerDecisions = (
  request: HttpClientRequest.HttpClientRequest,
  meaning: SpokenMeaning,
): Response => {
  const { work = 0 } = meaning;
  return Response.json({
    answers: readDecisionsBody(request).questions.map(({ choices = [], name, type }) => {
      if (type === "predicate") return { type, name, probability: work };
      const given = meaning[name as ChoiceName];
      const [meant, confidence] =
        typeof given === "string" ? [given, meaning.confidence ?? 1] : (given ?? [undefined, 1]);
      const choice =
        meant === undefined
          ? choices[0]!.value
          : (choices.find(
              ({ value, description }) => value === meant || description.includes(meant),
            )?.value ?? meant);
      return {
        type,
        name,
        choice,
        confidence,
        probabilities: [{ value: choice, probability: confidence }],
      };
    }),
  });
};
