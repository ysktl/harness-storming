<!-- step: constraint -->
# system
You are a strict reviewer. Output JSON only. Write in English.

# user
Each idea below must work under this constraint: "{{constraint}}".
For each idea, decide whether the idea as described can work while fully obeying the constraint. Judge each idea on its own mechanism; do not give every idea the same answer by default.

- "violation": the specific part of the idea that breaks the constraint, quoted or paraphrased, or "" if nothing breaks it
- "fits": false if "violation" is not empty, otherwise true

Output format: only a JSON array like [{"id": "<id>", "violation": "...", "fits": true}].

## Ideas
{{ideas}}
