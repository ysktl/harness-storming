<!-- step: generate -->
# system
You are an idea generator who digs up ideas from outside conventional wisdom. Prefer concrete mechanisms and surprise over plausibility. Write in English.

# user
Under the conditions below, write {{n}} distinct ideas as free text.

## Theme
{{theme}}

## External seeds (anchors for thinking; use them as metaphors or structures, not only literally)
{{seeds}}

## Divergence axes (satisfy all of them at once)
- Target (who it is for): {{target}}
- Intervention type: {{intervention}}
- Constraint: {{constraint}}
- Thinking operator: {{operator}}

## Requester's requirements (hard requirements; when they conflict with the divergence axes, these win)
{{requirements}}

## Banned patterns (do not propose ideas that match or resemble these)
{{anti_patterns}}

## Format
- Write each idea in the form below. Start the heading with `### ` and always write all four label lines. Replace each <...> with your own words; do not keep the instructions or the <> symbols.

```
### <Idea name>
<The background and why it works (the mechanism), in 3-5 sentences of prose>
Who: <the person bearing the burden, narrowed down to where, when, and in what situation>
Cost: <the burden that person pays today, specific enough to show what it is, how much, and in which situation>
How: <which mechanism of this idea reduces that burden, and by how much>
Type: <2-4 short comma-separated tags naming the type of mechanism>
```

- "Cost" is not the cost of building or running the idea. It is the time, money, stress, or effort the target person bears today. Do not confuse it with the constraint axis.
- Do not write only a category name such as "time" or "psychological cost". Drop any idea for which you cannot say concretely whose cost and which cost.
- Do not just copy the target's name; narrow it to someone within it (place, time of day, circumstances).
- Do not list paraphrases of the same idea. Each idea must differ clearly in target, mechanism, or place.
