// The card a chat turn starts from, so the first answer needs no tool call: what akasha already proved about the
// selected tile, district or table, or the repository brief when nothing is selected. Read from the run the chat is
// bound to; never from the network, never from a model.
import fs from "node:fs";
import path from "node:path";
import { dataObjectCard, fileCard, folderCard, readStoredGraph, resolveRef, type Card, type Graph, type UnderstandIndex } from "./understand-v1";

export type TurnCardSelection = { id: string; kind: string; label: string; file: string | null };
export type TurnCard = {
  schemaVersion: "akasha.chat_turn_card.v1";
  /** Where the card came from: stored in understand/v1/cards.json, or built at turn time from the stored graph. */
  source: "stored_card" | "stored_graph";
  /** The artifact a PROVEN claim built from this card cites as evidenceRef. */
  evidenceRef: "understand/v1/cards.json" | "understand/v1/graph.json";
  level: Card["level"];
  ref: string;
  text: string;
  tokens: number;
  /** Abstention reasons the card states; a TYPED_UNKNOWN built from the card may name only these. */
  unknownReasons: string[];
  /** File cards: distinct other files that call this one (the details panel's "files call this one"). */
  calledFrom?: number;
};
export type TurnCardMiss = { schemaVersion: "akasha.chat_turn_card.v1"; source: "none"; code: string; ref: string | null };

const readJson = (file: string): any => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };

function done(card: Card, source: TurnCard["source"]): TurnCard {
  return {
    schemaVersion: "akasha.chat_turn_card.v1", source,
    evidenceRef: source === "stored_card" ? "understand/v1/cards.json" : "understand/v1/graph.json",
    level: card.level, ref: card.id, text: card.text, tokens: card.tokens,
    unknownReasons: card.unknowns.map((u) => u.reason),
    ...(card.calledFrom !== undefined ? { calledFrom: card.calledFrom } : {}),
  };
}

/** The repository brief: the stored repo card plus one line per group. */
function briefCard(cards: UnderstandIndex): TurnCard {
  const groups = cards.groups.map((g) => `- group ${g.id}: ${g.what}`).join("\n");
  const card = done(cards.repo, "stored_card");
  const text = `${cards.repo.text}\ngroups:\n${groups}`;
  return { ...card, text, tokens: Math.ceil(text.length / 4) };
}

export function chatTurnCard(runRoot: string, selection: TurnCardSelection | null): TurnCard | TurnCardMiss {
  const miss = (code: string, ref: string | null = null): TurnCardMiss => ({ schemaVersion: "akasha.chat_turn_card.v1", source: "none", code, ref });
  const cards = readJson(path.join(runRoot, "understand", "v1", "cards.json")) as UnderstandIndex | null;
  if (!cards) return miss("UNDERSTAND_NOT_BUILT");
  if (!selection) return briefCard(cards);
  const stored = cards.groups.find((g) => g.id === selection.label || g.id === selection.id);
  if (stored) return done(stored, "stored_card");
  let graph: Graph;
  try { graph = readStoredGraph(runRoot); } catch { return miss("UNDERSTAND_GRAPH_MISSING", selection.label); }
  const attempt = (build: () => Card): TurnCard | null => { try { return done(build(), "stored_graph"); } catch { return null; } };
  if (selection.kind === "district" || selection.kind === "district_arc") return attempt(() => folderCard(graph, selection.label)) ?? miss("UNDERSTAND_FOLDER_NOT_FOUND", selection.label);
  if (selection.kind === "data_node" || selection.kind === "data_ray") return attempt(() => dataObjectCard(graph, selection.label)) ?? miss("UNDERSTAND_DATA_OBJECT_NOT_FOUND", selection.label);
  // A file tile, or a symbol: the card of the file that holds it.
  const ref = selection.file ?? selection.label;
  const files = resolveRef(graph, ref);
  if (files.length !== 1) return miss(files.length ? "UNDERSTAND_REF_AMBIGUOUS" : "UNDERSTAND_REF_NOT_FOUND", ref);
  return attempt(() => fileCard(graph, files[0]!)) ?? miss("UNDERSTAND_REF_NOT_FOUND", ref);
}
