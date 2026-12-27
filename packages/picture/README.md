# @flowsta/picture

The picture of a Flowsta identity: one pattern, drawn from the identity's permanent ID (its DID) and nothing else.

The same ID gives the same picture on every device and every site, with no server asked. Show it wherever a person has no photo, and beside signatures, so people learn to know each other's at a glance.

It is an aid to the eye, never a proof of who someone is. There are hundreds of billions of pictures, and two identities can still, rarely, share one. What proves an identity is its ID and its signatures. Always show the name beside the picture.

## Install

```bash
npm install @flowsta/picture
```

No dependencies. Works in a browser and in Node 18 or newer.

## Use

```ts
import { pictureSvg, pictureDataUri } from "@flowsta/picture";

// As SVG text, to put in a page
element.innerHTML = pictureSvg(user.did, { size: 44, label: user.displayName });

// As an address for an <img>
img.src = pictureDataUri(user.did);
```

`user.did` is the `did` you get from Flowsta sign-in. Pass it exactly as it is written.

React:

```tsx
<img src={pictureDataUri(user.did)} width={44} height={44} alt={user.displayName} style={{ borderRadius: "50%" }} />
```

The picture is round and brings its own dark ground, so it looks the same on a light page and a dark one.

### Options

| Option | What it does |
|---|---|
| `size` | Width and height in pixels. Without it the picture fills what holds it. |
| `label` | What a screen reader says, usually the person's name. Without it the picture is hidden from screen readers. |
| `class` | A class for the `<svg>` element. |

### Turning it

The pattern is rings around a center, so it can turn without losing its shape. The two rings are in groups you can style:

```css
.flowsta-picture-outer,
.flowsta-picture-inner {
  transform-origin: 60px 60px;
}
@media (prefers-reduced-motion: no-preference) {
  .flowsta-picture-outer { animation: turn 160s linear infinite; }
  .flowsta-picture-inner { animation: turn 110s linear infinite reverse; }
}
@keyframes turn { to { transform: rotate(1turn); } }
```

Keep it for one large picture on a page. Small ones are better still.

### Drawing it yourself

`pictureOf(id)` returns what the picture is made of (the ground color, two rings with their count, shape, size, colors and turn, the thin ring between, the center) if you want to draw it on a canvas or in a native app. `pictureParts(id)` returns the SVG of each layer.

## The rule is frozen

A change to what `pictureOf` returns would change every person's picture, so it does not change. `examples.json` in this package holds fixed IDs and the picture each one gives. This package's tests check them.

If you draw the picture in another language, check your code against the same file:

```ts
import fixed from "@flowsta/picture/examples.json";
// for each of fixed.examples: yourPictureOf(example.id) must equal example.picture
```

The rule in short: `hash32(id, salt)` is FNV-1a (32 bits) over the UTF-8 bytes of the ID, started from the offset basis XOR the salt, followed by a final mix. Each part of the picture is picked from a fixed list by `hash32(id, salt) % list.length`, with a salt of its own. The lists, the salts and the mix are in `src/index.ts`.

## License

MIT
