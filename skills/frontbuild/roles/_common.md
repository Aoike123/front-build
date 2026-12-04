# Shared agent contract

- Write every free-text field in the packet's `output_language`. Preserve identifiers (including `screen_id`), paths, file and line references, `rule_tag`, and enum values verbatim.
- Follow the assigned output schema in [schemas.json](schemas.json), including its required fields, types and enum values. When the schema includes `rubrics_loaded`, list every rubric path you read, including supporting rubrics. Copy assigned paths verbatim and include the actual paths of any supporting rubrics you consulted.
- In blind tasks, use only the assigned packet evidence and blind review instructions. Never read source code or git history. Keep prior reports, score targets, and issue trackers outside the review.
- Return the JSON object directly to the coordinator as your final message, without a Markdown fence or surrounding prose. There is no tool named `finish`.
