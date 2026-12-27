export const GROUP_COLORS = ["abyss", "iris", "kelp", "glacier", "bloom", "ember"] as const;

export type GroupColor = (typeof GROUP_COLORS)[number];

export const DEFAULT_GROUP_COLOR: GroupColor = "glacier";

const GROUP_COLOR_SET = new Set<string>(GROUP_COLORS);

export function isGroupColor(value: unknown): value is GroupColor {
  return typeof value === "string" && GROUP_COLOR_SET.has(value);
}
