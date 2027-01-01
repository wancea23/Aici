import { test } from "node:test";
import assert from "node:assert/strict";
import { fitInCss, fitView, placePicture, toScreen, type Picture, type Size } from "../../src/features/map/view";

const phone = { width: 412, height: 615 };
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 0.01, `${a} is not ${b}`);

test("the first view has every pin in it, with room around them", () => {
  const places = [
    { lat: 46.987, lng: 28.764 },
    { lat: 47.096, lng: 28.868 },
    { lat: 47.02, lng: 28.8 },
  ];
  for (const size of [phone, { width: 1350, height: 732 }]) {
    const view = fitView(places, size);
    const at = places.map((p) => toScreen(p, view, size));
    const xs = at.map((p) => p.x);
    const ys = at.map((p) => p.y);
    assert.ok(Math.min(...xs) >= 39.99 && Math.max(...xs) <= size.width - 39.99);
    assert.ok(Math.min(...ys) >= 69.99 && Math.max(...ys) <= size.height - 29.99);
    // as close as possible: the pins reach the edge of that room in one direction
    const tight = Math.min(size.width - 80 - (Math.max(...xs) - Math.min(...xs)), size.height - 100 - (Math.max(...ys) - Math.min(...ys)));
    near(tight, 0);
  }
});

test("one place, or several on a line, does not zoom in forever", () => {
  assert.equal(fitView([{ lat: 47, lng: 28.8 }], phone).zoom, 15);
  const line = fitView([{ lat: 47, lng: 28.8 }, { lat: 47, lng: 28.9 }], phone);
  assert.ok(line.zoom > 10 && line.zoom < 15);
});

// The numbers MapLibre 6.9.0 gives for the same boxes.
test("the view is the one MapLibre would choose", () => {
  const box = [{ lat: 46.987, lng: 28.764 }, { lat: 47.096, lng: 28.868 }];
  const answers: [Size, number, number, number][] = [
    [{ width: 412, height: 615 }, 28.81600000, 47.04579710, 11.13223709],
    [{ width: 1350, height: 732 }, 28.81600000, 47.04497709, 11.43995186],
  ];
  for (const [size, lng, lat, zoom] of answers) {
    const view = fitView(box, size);
    assert.ok(Math.abs(view.lng - lng) < 1e-6 && Math.abs(view.lat - lat) < 1e-6 && Math.abs(view.zoom - zoom) < 1e-6, JSON.stringify(view));
  }
});

test("the picture lies under the pins, and is not used where it can't be", () => {
  const picture: Picture = { lat: 47.03, lng: 28.85, zoom: 11, width: 1456, height: 1806, src: "" };
  const view = { lat: 47.04, lng: 28.82, zoom: 11.5 };
  const place = placePicture(picture, view, phone)!;
  near(place.width, 1456 * Math.SQRT2);
  const middle = toScreen(picture, view, phone);
  near(place.left + place.width / 2, middle.x);
  near(place.top + place.height / 2, middle.y);

  assert.equal(placePicture(picture, { ...view, zoom: 8.5 }, phone), null, "smaller than the screen");
  assert.equal(placePicture(picture, { ...view, lng: 29.2 }, phone), null, "the view is next to it");
  assert.equal(placePicture(picture, { ...view, zoom: 13 }, phone), null, "too blurred");
});

// .map-picture in globals.css does these sums in the browser.
test("CSS puts the picture where the script puts it", () => {
  const tall: Picture = { lat: 47.02, lng: 28.85, zoom: 11, width: 1108, height: 1398, src: "" };
  const wide: Picture = { ...tall, zoom: 11.5, width: 2966, height: 1648 };
  const places = [
    { lat: 46.987, lng: 28.764 },
    { lat: 47.096, lng: 28.868 },
  ];
  for (const [size, picture, name] of [
    [phone, tall, "tall"],
    [{ width: 1350, height: 732 }, wide, "wide"],
  ] as const) {
    const css = fitInCss(places, tall, wide) as Record<string, string>;
    const n = (key: string) => Number(css[`--${key}`]);
    const world = Math.min((size.width - 80) / n("reach-x"), (size.height - 100) / n("reach-y"), 512 * 2 ** 15);
    const place = placePicture(picture, fitView(places, size), size)!;
    near(n(`${name}-width`) * world, place.width);
    near(n(`${name}-height`) * world, place.height);
    near(size.width / 2 + (n("middle-x") - n(`${name}-width`) / 2) * world, place.left);
    near(size.height / 2 + 20 + (n("middle-y") - n(`${name}-height`) / 2) * world, place.top);
  }
});
