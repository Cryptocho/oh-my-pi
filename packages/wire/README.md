# @oh-my-pi/pi-wire

Dependency-free JSON shapes and constants shared by omp packages.

The root module exports session message and entry shapes, tool intent helpers, generic UI request shapes, and the share URL default. Subpaths also expose rich text, shell trace and visualization, stream, Spotlight, and Tern Surface Protocol types.

```ts
import type { SessionEntry, WireMessage } from "@oh-my-pi/pi-wire";
import { INTENT_FIELD, toolIntentLabel } from "@oh-my-pi/pi-wire";
import type { TspFrame } from "@oh-my-pi/pi-wire";
```

These types describe data only. Each transport owns its framing, validation, and runtime behavior.
