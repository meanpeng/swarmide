/** Types for the vendored GrokBot character library (./grokbot.js, MIT). Only the surface this app uses. */
export type GrokBotState = 'idle' | 'typing' | 'working' | 'done' | 'alert' | 'notify' | 'sleeping' | 'sad' | 'listening';
export type GrokBotExpression = 'normal' | 'happy' | 'squint' | 'surprised' | 'round' | 'sleepy' | 'sad' | 'focused';

export interface GrokBotOptions {
  shape?: string;
  /** Palette name or hex colour; light bodies get dark eyes automatically. */
  color?: string;
  size?: number;
  state?: GrokBotState;
  eyeColor?: string;
  followPointer?: boolean;
  /** Idle blinking, glancing and small mischief. */
  autonomous?: boolean;
  extent?: number;
  /** Render once without animation. */
  still?: boolean;
}

declare class GrokBot {
  constructor(host: Element, opts?: GrokBotOptions);
  readonly state: GrokBotState;
  setColor(color: string): this;
  setShape(name: string, opts?: { boing?: boolean }): this;
  setSize(px: number): this;
  setExpression(name: GrokBotExpression, instant?: boolean): this;
  setState(state: GrokBotState): this;
  look(x: number, y: number, hold?: number): this;
  blink(double?: boolean): this;
  wink(side?: 'L' | 'R'): this;
  bounce(power?: number): this;
  shake(): this;
  surprise(): this;
  spin(dir?: 1 | -1, opts?: { turns?: number; dur?: number; tilt?: number }): this;
  intro(): this;
  spit(): this;
  morph(name: string): this;
  destroy(): void;

  static readonly SHAPE_NAMES: readonly string[];
  static readonly PICKER_SHAPES: readonly string[];
  static readonly COLORS: Readonly<Record<string, string>>;
  static readonly STATES: readonly GrokBotState[];
  /** SVG path (viewBox -1.12…1.12) of a shape's outline. */
  static shapePath(name: string): string;
  static readonly SHAPES: Readonly<Record<string, { eye: [number, number, number] }>>;
}

export default GrokBot;
