import type { AnyNode, Document, Element } from "domhandler";
import { findOne } from "domutils";

// DOM and text helpers shared by the page parsers (htmlparser2 documents).

/** Whitespace, non-breaking spaces included, collapsed to single spaces and trimmed. */
export const clean = (text: string): string => text.replace(/\s+/g, " ").trim();

export const hasClass = (e: Element, name: string): boolean => (e.attribs.class ?? "").split(/\s+/).includes(name);

/** The first descendant with this id: under a document or element, or within a node list. */
export function byId(root: Document | Element | AnyNode[], id: string): Element | null {
  return findOne((e) => e.attribs.id === id, Array.isArray(root) ? root : root.children);
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** 0–11 for an English month name or abbreviation in any case ("Aug", "aug", "August"), else -1. */
export const monthIndex = (name: string): number => MONTHS.indexOf(name.slice(0, 3).toLowerCase());
