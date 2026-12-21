Propose conventional commit for staged changes.

{% if user_context %}
User context:
{{user_context}}
{% endif %}

Inspect staged changes: git_* tools. Deeper per-file summaries: call analyze_files. Finish: propose_commit | split_commit.
