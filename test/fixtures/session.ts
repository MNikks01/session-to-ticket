import type { RrwebEvent } from "../../src/modules/sessions/rrweb.js";

const el = (id: number, tagName: string, attributes: Record<string, string>, text?: string) => ({
  type: 2,
  id,
  tagName,
  attributes,
  childNodes: text ? [{ type: 3, id: id + 1000, textContent: text }] : [],
});

/**
 * A checkout session with one of each bug: rage clicks on "Pay now", a JavaScript error, a failed order request and
 * a dead "Help" link. The card number typed into the field must never appear in any output.
 */
export function checkoutSession(start = 1_700_000_000_000): RrwebEvent[] {
  const at = (ms: number) => start + ms;
  const click = (ms: number, id: number, x = 100, y = 200): RrwebEvent => ({ type: 3, timestamp: at(ms), data: { source: 2, type: 2, id, x, y } });
  return [
    { type: 4, timestamp: at(0), data: { href: "https://shop.test/checkout/98765?token=secret-token", width: 1280, height: 800 } },
    {
      type: 2,
      timestamp: at(10),
      data: {
        node: {
          type: 0,
          id: 1,
          childNodes: [
            {
              type: 2,
              id: 2,
              tagName: "body",
              attributes: {},
              childNodes: [
                el(10, "button", {}, "Pay now"),
                el(11, "input", { placeholder: "Card number", value: "4111 1111 1111 1111" }),
                el(12, "a", { href: "/help" }, "Help"),
              ],
            },
          ],
        },
      },
    },
    { type: 3, timestamp: at(500), data: { source: 5, id: 11, text: "4111 1111 1111 1111", isChecked: false } },
    { type: 3, timestamp: at(900), data: { source: 5, id: 11, text: "4111 1111 1111 1111 ", isChecked: false } },
    click(1_000, 10),
    click(1_200, 10),
    click(1_400, 10),
    click(1_600, 10),
    { type: 5, timestamp: at(1_700), data: { tag: "error", payload: { message: "TypeError: Cannot read properties of undefined (reading 'total') at order 98765" } } },
    {
      type: 6,
      timestamp: at(2_000),
      data: {
        plugin: "rrweb/network@1",
        payload: {
          requests: [
            { name: "https://api.shop.test/orders/123?card=4111", method: "POST", responseStatus: 502 },
            { name: "https://api.shop.test/cart", method: "GET", responseStatus: 200 },
          ],
        },
      },
    },
    click(5_000, 12, 600, 40),
    { type: 3, timestamp: at(8_000), data: { source: 1, positions: [] } },
  ];
}
