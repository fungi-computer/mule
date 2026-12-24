import { expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { imageSize } from "image-size";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { run } from "../src/effect.js";
import { fitRequestImages } from "../src/request-images.js";
import type { ImageContent, Message } from "../src/types.js";
import { fauxRun, userMessage } from "./support.js";

/** A real PNG header of the given size, padded to `characters` of base64. */
function png(name: number, side = 512, characters = 137_000): ImageContent {
  const bytes = new Uint8Array(Math.floor((characters * 3) / 4));
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  bytes.set(new TextEncoder().encode("IHDR"), 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, side);
  view.setUint32(20, side);
  view.setUint32(40, name);
  return {
    type: "image",
    mimeType: "image/png",
    data: Buffer.from(bytes).toString("base64"),
  };
}

const looked = (image: ImageContent, id: number): Message[] => [
  fauxAssistantMessage([
    { type: "toolCall", id: `look-${String(id)}`, name: "read", arguments: {} },
  ]),
  {
    role: "toolResult",
    toolCallId: `look-${String(id)}`,
    toolName: "read",
    content: [{ type: "text", text: `shot-${String(id)}.png` }, image],
    isError: false,
    timestamp: 1,
  },
];

const lookedTogether = (images: readonly ImageContent[], turn: number) => {
  const ids = images.map((_, index) => `turn-${String(turn)}-${String(index)}`);
  return [
    fauxAssistantMessage(
      ids.map((id) => ({
        type: "toolCall" as const,
        id,
        name: "read",
        arguments: {},
      })),
    ),
    ...images.map((image, index): Message => ({
      role: "toolResult",
      toolCallId: ids[index] ?? "",
      toolName: "read",
      content: [image],
      isError: false,
      timestamp: 1,
    })),
  ];
};

const imagesIn = (messages: readonly Message[]) =>
  messages.flatMap((message) =>
    message.role === "assistant" ||
    message.role === "system" ||
    !Array.isArray(message.content)
      ? []
      : message.content.filter((part) => part.type === "image"),
  );

type Route = Parameters<typeof fitRequestImages>[0];
const route = (
  provider: string,
  api: Route["api"],
  contextWindow = 1_000_000,
): Route => ({ provider, api, contextWindow });

const megabyte = 1_000_000;
/** Each route with the limits its provider publishes. */
const routes = [
  {
    name: "own Anthropic key, 200k window",
    model: route("anthropic", "anthropic-messages", 200_000),
    limits: { images: 100, bytes: 128 * megabyte, largeUpTo: 20 },
  },
  {
    name: "own Anthropic key, 1M window",
    model: route("anthropic", "anthropic-messages"),
    limits: { images: 600, bytes: 128 * megabyte, largeUpTo: 20 },
  },
  {
    name: "Fungi's gateway",
    model: route("@fungi", "openai-responses"),
    limits: { images: 1_500, bytes: 8 * megabyte, largeUpTo: Infinity },
  },
  {
    name: "Fungi's gateway from a Local Agent",
    model: route("fungi", "openai-completions"),
    limits: { images: 1_500, bytes: 8 * megabyte, largeUpTo: Infinity },
  },
  {
    name: "Bedrock",
    model: route("amazon-bedrock", "bedrock-converse-stream", 200_000),
    limits: { images: 100, bytes: 20 * megabyte, largeUpTo: 20 },
  },
  {
    name: "Gemini",
    model: route("google", "google-generative-ai"),
    limits: { images: 3_600, bytes: 20 * megabyte, largeUpTo: Infinity },
  },
  {
    name: "OpenAI",
    model: route("openai", "openai-responses"),
    limits: { images: 1_500, bytes: 512 * megabyte, largeUpTo: Infinity },
  },
  {
    name: "Groq",
    model: route("groq", "openai-completions", 131_072),
    limits: { images: 3, bytes: 20 * megabyte, largeUpTo: Infinity },
  },
] as const;

type Limits = (typeof routes)[number]["limits"];

/** A refusal as the provider documents it, or nothing. */
function refusal(
  messages: readonly Message[],
  limits: Limits,
): string | undefined {
  const images = imagesIn(messages);
  if (images.length > limits.images) return "too many images";
  // The text of these chats is far below the megabyte left for it.
  const characters = images.reduce((sum, { data }) => sum + data.length, 0);
  if (characters > limits.bytes - megabyte) return "request too large";
  if (
    images.length > limits.largeUpTo &&
    images.some(
      ({ data }) =>
        imageSize(Buffer.from(data.slice(0, 400), "base64")).width > 3_000,
    )
  )
    return "many-image requests: an image is over 3000 pixels";
  return undefined;
}

const pictures = [
  { kind: "Local's largest", image: (n: number) => png(n) },
  { kind: "small", image: (n: number) => png(n, 512, 4_000) },
  {
    kind: "a Computer's largest",
    image: (n: number) => png(n, 1_024, 699_000),
  },
  {
    kind: "some very wide",
    image: (n: number) => png(n, n % 7 === 0 ? 3_840 : 512, 40_000),
  },
];

it.each(
  routes.flatMap((each) =>
    pictures.map((picture) => ({ ...each, ...picture })),
  ),
)(
  "$name takes every request of a chat with 150 images ($kind)",
  ({ model, limits, image }) => {
    const chat: Message[] = [userMessage("Review the game's pictures.")];
    let previous: readonly ImageContent[] = [];
    let trims = 0;
    for (let index = 0; index < 150; index += 1) {
      const shown = image(index);
      chat.push(...looked(shown, index));
      const request = fitRequestImages(model, chat);
      expect(refusal(request, limits)).toBeUndefined();
      const carried = imagesIn(request);
      expect(carried.at(-1)).toBe(shown);
      if (index > 0 && carried[0] !== previous[0]) {
        trims += 1;
        // Well below the limit, so the next trim is a while away.
        if (limits.images > 3)
          expect(carried.length).toBeLessThan(previous.length * 0.7);
      }
      previous = carried;
    }
    // Three images leave no room for batches.
    if (limits.images === 3) return;
    // Only a chat its provider would refuse loses images, and then in batches.
    if (refusal(chat, limits) === undefined && limits.bytes > 8 * megabyte)
      expect(trims).toBeLessThanOrEqual(1);
    expect(trims).toBeLessThan(40);
  },
);

it("shows every image opened together that one request can hold", () => {
  const { model, limits } = routes[2];
  const large = (n: number) => png(n, 1_024, 699_000);
  const chat: Message[] = [userMessage("Compare the pictures.")];
  for (let turn = 0; turn < 6; turn += 1) {
    const opened = Array.from({ length: 5 }, (_, n) => large(turn * 10 + n));
    chat.push(...lookedTogether(opened, turn));
    const request = fitRequestImages(model, chat);
    expect(refusal(request, limits)).toBeUndefined();
    expect(imagesIn(request).slice(-5)).toEqual(opened);
    expect(JSON.stringify(request)).not.toContain("was not shown");
  }
  // Ten do not fit in one request: as many as fit are shown, and the others
  // are named for what they are, not as older ones.
  const tooMany = Array.from({ length: 10 }, (_, n) => large(100 + n));
  chat.push(...lookedTogether(tooMany, 6));
  const request = fitRequestImages(model, chat);
  expect(refusal(request, limits)).toBeUndefined();
  expect(imagesIn(request)).toEqual(tooMany.slice(-8));
  expect(JSON.stringify(request).split("was not shown")).toHaveLength(3);
  // A second pass over the prepared request changes nothing.
  expect(fitRequestImages(model, request)).toBe(request);
});

it("sends the same start on the turns between two trims", () => {
  const { model } = routes[2];
  const chat: Message[] = [userMessage("Review the game's pictures.")];
  let previous: readonly Message[] = [];
  let changed = 0;
  for (let index = 0; index < 150; index += 1) {
    chat.push(...looked(png(index), index));
    const request = fitRequestImages(model, chat);
    const start = request.slice(0, previous.length);
    if (JSON.stringify(start) !== JSON.stringify(previous)) changed += 1;
    previous = request;
  }
  // About 21 pictures of this size fit between two trims.
  expect(changed).toBe(5);
});

it("keeps all 150 images where the provider takes them", () => {
  const chat = Array.from({ length: 150 }, (_, n) => looked(png(n), n)).flat();
  expect(fitRequestImages(routes[1].model, chat)).toBe(chat);
  expect(fitRequestImages(routes[6].model, chat)).toBe(chat);
});

it("says in place of an image that it can be read again, once per message", () => {
  const many = Array.from({ length: 90 }, (_, n) => png(n, 512, 4_000));
  const [first, ...rest] = many;
  if (first === undefined) throw new Error("No image");
  const messages: Message[] = [
    { role: "user", content: [first], timestamp: 1 },
    ...looked(first, 1),
  ];
  const result = messages.at(-1);
  if (result?.role !== "toolResult") throw new Error("No result");
  result.content.push(...rest);
  const next = Array.from({ length: 20 }, (_, n) => png(n, 512, 4_000));
  messages.push(...lookedTogether(next, 2));
  const before = structuredClone(messages);
  const [user, , tool] = fitRequestImages(routes[0].model, messages);
  expect(user?.content).toEqual([
    {
      type: "text",
      text: "(An older attached image was here. It is no longer sent, to make room for newer ones.)",
    },
  ]);
  if (tool?.role !== "toolResult") throw new Error("No tool result");
  expect(tool.content.slice(0, 3)).toEqual([
    { type: "text", text: "shot-1.png" },
    {
      type: "text",
      text: "(An older image was here. It is no longer sent, to make room for newer ones. Read the file again to see it.)",
    },
    expect.objectContaining({ type: "image" }),
  ]);
  expect(messages).toEqual(before);
});

it("leaves an ordinary chat's messages as they are", () => {
  const messages = [userMessage("Look."), ...looked(png(1), 1)];
  expect(fitRequestImages(routes[0].model, messages)).toBe(messages);
});

it("gives up quickly on a file that only starts like a JPEG", () => {
  // image-size before 2.1.0 needed quadratic time for such a file. This one is
  // as large as all images of a request to Fungi's gateway together.
  const hostile = new Uint8Array(4_500_000);
  hostile.set([0xff, 0xd8, 0xff, 0xe0]);
  const messages = looked(
    {
      type: "image",
      mimeType: "image/jpeg",
      data: Buffer.from(hostile).toString("base64"),
    },
    1,
  );
  expect(fitRequestImages(routes[2].model, messages)).toBe(messages);
});

it("applies to the request a run really sends", async () => {
  const { settings } = fauxRun([fauxAssistantMessage("Reviewed.")]);
  const messages = Array.from({ length: 150 }, (_, n) =>
    looked(png(n), n),
  ).flat();
  let sent: readonly Message[] = [];
  const outcome = await Effect.runPromise(
    run({
      ...settings,
      messages: [userMessage("Review."), ...messages, userMessage("Done?")],
      stream: (model, context, options) => {
        sent = context.messages;
        return settings.stream(model, context, options);
      },
    }),
  );
  expect(outcome.status).toBe("completed");
  expect(refusal(sent, routes[4].limits)).toBeUndefined();
  expect(imagesIn(sent).length).toBeGreaterThan(30);
  expect(imagesIn(sent).length).toBeLessThan(150);
});
