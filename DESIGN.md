# DESIGN.md — identité visuelle « SaaS clair »

## Idée
Fond gris très clair, cartes blanches arrondies, un seul bleu vif pour les actions. Thème sombre
charbon (pas bleu nuit). Rouge, ambre, vert = état d'une machine, rien d'autre.

## Couleurs (`frontend/src/index.css`)
| Rôle | Clair | Sombre |
|---|---|---|
| Fond | `#f6f7f9` | `#0d0f13` |
| Carte | `#ffffff` | `#15181e` |
| Texte | `#101828` | `#f2f4f7` |
| Texte discret | `#5d6676` | `#98a2b3` |
| Accent et bouton principal | `#2459f0` | `#5b8cff` |
| Danger / Attention / OK | `#b42318` / `#b07d00` / `#2f7a3e` | `#ff7f6e` / `#f2c14e` / `#6fd08c` |

## Polices
Geist pour tout le texte et les titres. JetBrains Mono pour les chiffres (`.num`) et les clés.

## Règles
1. Le bleu veut dire « action ». Jamais un état.
2. Coins 8 à 12 px, bordure fine, ombre très légère.
3. Un état n'est jamais montré par la couleur seule.
4. Mouvement sobre, coupé si `prefers-reduced-motion`.
5. Contraste du texte d'au moins 4,5:1, focus visible.
