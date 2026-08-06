# Opus Sanfran

A third-person open-world driving game set in a procedural San Francisco. The
city, vehicles, people, effects, textures, and audio are generated in code; the
game imports no art assets.

## Play

The frozen benchmark build is deployed at
<https://kshr-ai.github.io/opus-sanfran/>.

- `WASD` — move or drive
- `Shift` — sprint
- `E` — enter or exit a vehicle
- `Space` — brake
- Mouse drag — look around
- `R` — restart the run

## Run locally

```sh
node tools/serve.mjs
```

Open <http://127.0.0.1:5173/>. The game has no runtime server or private API.

## Build the Mirage artifact

Requires Node.js 24 and pnpm 11.7.

```sh
pnpm install --frozen-lockfile
pnpm run build:mirage
```

The build writes the complete static game to `dist/index.html`, including a
module manifest for hosts without directory listings and the declared cover at
`dist/assets/cover.png`.

## License

Project code is MIT-licensed. Three.js is distributed under its MIT License;
see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
