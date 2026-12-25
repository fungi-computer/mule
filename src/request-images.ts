import * as Option from "effect/Option";
import { imageSize } from "image-size";
import type {
  Api,
  ImageContent,
  Message,
  Model,
  TextContent,
} from "./types.js";

/** What one model request may carry in images. */
type ImageRoom = Readonly<{
  images: number;
  /** Base64 characters of all images, leaving room for the chat's text. */
  characters: number;
  /** More images than this and none may be over {@link largeSidePixels}. */
  withLargeImage: number;
}>;

const largeSidePixels = 3_000;

/**
 * The room of the model and route really used, from the providers' own pages
 * (read 2026-12-24). A provider refuses the whole request, and the next one
 * would carry the same images, so the chat could never go on.
 */
function imageRoom(
  model: Pick<Model<Api>, "api" | "provider" | "contextWindow">,
): ImageRoom {
  // Claude: 100 images for a 200k window, 600 for the larger ones.
  const claude = {
    images: model.contextWindow > 200_000 ? 600 : 100,
    withLargeImage: 20,
  };
  // Fungi's gateway takes 8 MB (`maxRequestBytes` in the Hub). A hosted Agent on
  // the Team's own key also builds its request in a Worker's small memory.
  if (model.provider === "fungi" || model.provider.startsWith("@"))
    return { images: 100, characters: 6_000_000, withLargeImage: 20 };
  // Anthropic itself takes 128 MB, the clouds that resell its API 30 or 32 MB.
  if (model.api === "anthropic-messages")
    return {
      ...claude,
      characters: model.provider === "anthropic" ? 100_000_000 : 24_000_000,
    };
  if (model.api === "bedrock-converse-stream")
    return { ...claude, characters: 15_000_000 };
  // Gemini: 3,600 images, 20 MB for a request with inline images.
  if (model.provider === "google")
    return {
      images: 3_600,
      characters: 15_000_000,
      withLargeImage: Number.POSITIVE_INFINITY,
    };
  // OpenAI: 1,500 images, 512 MB.
  if (model.provider === "openai")
    return {
      images: 1_500,
      characters: 100_000_000,
      withLargeImage: Number.POSITIVE_INFINITY,
    };
  // Groq: 3 or 5 images by model, 20 MB.
  if (model.provider === "groq")
    return {
      images: 3,
      characters: 15_000_000,
      withLargeImage: Number.POSITIVE_INFINITY,
    };
  // A route without a published limit may lead to any of these models.
  return { images: 100, characters: 15_000_000, withLargeImage: 20 };
}

/**
 * A full request drops to half its room. The start of the request then stays
 * the same for many turns, so the provider's prompt cache keeps working.
 */
const half = (room: ImageRoom): ImageRoom => ({
  images: room.images / 2,
  characters: room.characters / 2,
  withLargeImage: room.withLargeImage / 2,
});

const toolImageLeft =
  "(An older image was here. It is no longer sent, to make room for newer ones. Read the file again to see it.)";
const unseenImageLeft =
  "(Not all images of this turn fit in one request, so this one was not shown. Read the file again to see it.)";
const attachedImageLeft =
  "(An older attached image was here. It is no longer sent, to make room for newer ones.)";

type ImageMessage = Extract<Message, { role: "user" | "toolResult" }>;

function parts(message: ImageMessage): readonly (TextContent | ImageContent)[] {
  return Array.isArray(message.content) ? message.content : [];
}

function leftText(message: ImageMessage, why: Left): string {
  if (message.role === "user") return attachedImageLeft;
  return why === "unseen" ? unseenImageLeft : toolImageLeft;
}

function carriesImages(message: Message): message is ImageMessage {
  return message.role === "user" || message.role === "toolResult";
}

const largeImages = new WeakMap<ImageContent, boolean>();

/** Base64 text that nearly always holds the whole header; a multiple of 4. */
const headerCharacters = 65_536;

/** The longer side in pixels, or nothing when the header cannot be read. */
const largestSide = Option.liftThrowable((data: string): number => {
  const { width, height } = imageSize(
    Uint8Array.from(atob(data), (character) => character.charCodeAt(0)),
  );
  return Math.max(width, height);
});

/**
 * Whether a side is over the stricter limit. An image nobody here can read
 * counts as an ordinary one: its provider judges it.
 */
function isLarge(image: ImageContent): boolean {
  const known = largeImages.get(image);
  if (known !== undefined) return known;
  const side = largestSide(image.data.slice(0, headerCharacters)).pipe(
    // A long header needs the whole image.
    Option.orElse(() => largestSide(image.data)),
    Option.getOrElse(() => 0),
  );
  const large = side > largeSidePixels;
  largeImages.set(image, large);
  return large;
}

/**
 * The images of each turn: everything between two answers of the model. A
 * request goes out only when its last turn is complete.
 */
function imagesByTurn(
  messages: readonly Message[],
): readonly (readonly ImageContent[])[] {
  const turns: ImageContent[][] = [[]];
  for (const message of messages) {
    if (message.role === "assistant") turns.push([]);
    else if (carriesImages(message))
      turns
        .at(-1)
        ?.push(...parts(message).filter((part) => part.type === "image"));
  }
  return turns.filter((turn) => turn.length > 0);
}

/** Why an image is not in the request. */
type Left = "older" | "unseen";

/**
 * The images that leave the request, oldest first. Replayed turn by turn from
 * the start of the chat, so the answer changes only when a trim happens.
 *
 * Earlier turns make room first, down to half. The model has not seen the
 * newest turn yet, so that one loses only what no request could hold.
 */
function imagesLeaving(
  turns: readonly (readonly ImageContent[])[],
  most: ImageRoom,
): readonly Left[] {
  const afterTrim = half(most);
  const judgeSize = Number.isFinite(most.withLargeImage);
  const images: ImageContent[] = [];
  const left: Left[] = [];
  let characters = 0;
  let large = 0;
  const over = (limit: ImageRoom) => {
    const count = images.length - left.length;
    return (
      count > limit.images ||
      characters > limit.characters ||
      (large > 0 && count > limit.withLargeImage)
    );
  };
  const leave = (why: Left) => {
    const image = images[left.length];
    if (image === undefined) return;
    characters -= image.data.length;
    if (judgeSize && isLarge(image)) large -= 1;
    left.push(why);
  };
  for (const turn of turns) {
    const start = images.length;
    images.push(...turn);
    for (const image of turn) {
      characters += image.data.length;
      if (judgeSize && isLarge(image)) large += 1;
    }
    if (!over(most)) continue;
    while (left.length < start && over(afterTrim)) leave("older");
    while (left.length < images.length - 1 && over(most)) leave("unseen");
  }
  return left;
}

/**
 * A message's content with its images left as the line a request uses, for a
 * host that cannot load them all. What a request carries is still decided by
 * the trim of the request, from whatever the host did load.
 */
export function leaveImages(
  role: "user" | "toolResult",
  content: readonly (TextContent | ImageContent)[],
): (TextContent | ImageContent)[] {
  const first = content.findIndex((part) => part.type === "image");
  const line = role === "user" ? attachedImageLeft : toolImageLeft;
  return content.flatMap((part, index): (TextContent | ImageContent)[] => {
    if (part.type !== "image") return [part];
    return index === first ? [{ type: "text", text: line }] : [];
  });
}

/**
 * The base64 characters of pictures a run keeps once they pass it, for a host
 * that bounds them, and the step they leave in. At least 6,000,000 stay, the
 * room of a request through Fungi.
 */
const heldPictureCharacters = 10_000_000;
const heldPictureStep = 4_000_000;

const pictureCharacters = (message: Message): number =>
  carriesImages(message)
    ? parts(message).reduce(
        (sum, part) => sum + (part.type === "image" ? part.data.length : 0),
        0,
      )
    : 0;

/**
 * Let go of a run's oldest pictures once it holds too many, with the line a
 * request uses in their place, in the run's context and in its new messages.
 * Messages keep their places. What the model has not answered stays whole.
 */
export function leaveHeldPictures(
  context: Message[],
  newMessages: Message[],
): void {
  // A shortened context no longer holds the run's earlier messages.
  const current = new Set(context);
  const all = [
    ...newMessages.filter((message) => !current.has(message)),
    ...context,
  ];
  const total = all.reduce(
    (sum, message) => sum + pictureCharacters(message),
    0,
  );
  if (total <= heldPictureCharacters) return;
  let excess =
    Math.ceil((total - heldPictureCharacters) / heldPictureStep) *
    heldPictureStep;
  const unanswered = new Set<Message>();
  for (let index = context.length - 1; index >= 0; index -= 1) {
    const message = context[index];
    if (message === undefined || message.role === "assistant") break;
    unanswered.add(message);
  }
  const left = new Map<Message, Message>();
  for (const message of all) {
    if (excess <= 0) break;
    if (unanswered.has(message) || !carriesImages(message)) continue;
    const characters = pictureCharacters(message);
    if (characters === 0) continue;
    excess -= characters;
    left.set(message, {
      ...message,
      content: leaveImages(message.role, parts(message)),
    });
  }
  for (const messages of [context, newMessages])
    messages.forEach((message, index) => {
      messages[index] = left.get(message) ?? message;
    });
}

/**
 * Leave the oldest images out of a request that carries more than a provider
 * takes, with a line of text in their place. The stored chat keeps them all.
 */
export function fitRequestImages(
  model: Pick<Model<Api>, "api" | "provider" | "contextWindow">,
  messages: readonly Message[],
): readonly Message[] {
  const leaving = imagesLeaving(imagesByTurn(messages), imageRoom(model));
  if (leaving.length === 0) return messages;
  let index = 0;
  return messages.map((message) => {
    if (index >= leaving.length || !carriesImages(message)) return message;
    const content: (TextContent | ImageContent)[] = [];
    // Several images that left one message for one reason need one line.
    const said = new Set<Left>();
    for (const part of parts(message)) {
      const why = part.type === "image" ? leaving[index++] : undefined;
      if (why === undefined) content.push(part);
      else if (!said.has(why)) {
        content.push({ type: "text", text: leftText(message, why) });
        said.add(why);
      }
    }
    return said.size > 0 ? { ...message, content } : message;
  });
}
