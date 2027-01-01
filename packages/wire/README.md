# @oh-my-pi/pi-wire

Dependency-free JSON shapes and constants shared by omp packages.

The root module exports session message and entry shapes, tool intent helpers, generic UI request shapes, and the share URL default. Subpaths also expose rich text, shared TUI component props, shell trace and visualization, stream, and Spotlight data.

```ts
import type { SessionEntry, WireMessage } from "@oh-my-pi/pi-wire";
import { INTENT_FIELD, toolIntentLabel } from "@oh-my-pi/pi-wire";
import type { TspPickerItem, TspSpan } from "@oh-my-pi/pi-wire";
```

These types describe data only. Each consumer owns its rendering, validation, and runtime behavior.
