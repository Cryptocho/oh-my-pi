Context source update for {{source}}:

{% if reset %}
The source is back to its version from the start of this session. Discard all earlier updates from this source.
{% else %}
{% if removed %}
The source was removed. Forget the previously loaded guidance from this source.
{% else %}
This is the cumulative source-level change from the version loaded at the start of this session. Apply it as a replacement for earlier updates from this source; do not treat it as a new user request.

```diff
{{delta}}
```
{% endif %}
{% endif %}
