# desk-mods

Trois mods pour ceux qui passent leur journée dans Claude Code. Ils ajoutent ce que l'interface ne montre pas : ce que le prochain message va coûter, ce que font tes subagents et si une autre session s'apprête à modifier le même fichier.

English: [README.md](README.md)

## Ce qu'il y a dedans

**Garde-fou du cache** (bâti sur cache-tax, de Karan Bansal)
- Avant un message qui réécrirait un cache de prompt froid de 50 000 jetons ou plus, il retient le message une fois et affiche le prix. Renvoie-le et il passe. Un contexte froid plus petit passe directement. `/cache-tax guard warn` affiche plutôt le prix et envoie tout de suite ; `/cache-tax guard refuse` rétablit la retenue.
- `/keepwarm` envoie un petit ping après 50 minutes d'inactivité pour que le cache reste en lecture, pas en réécriture. Il s'arrête tout seul à la fin de sa fenêtre, si un ping échoue, ou si un ping trouve le cache déjà disparu.
- `/handoff` demande à Haiku une note de reprise (objectif, état, décisions, ce qui est vérifié et ce qui ne l'est pas, fichiers, questions ouvertes, prochaine étape) et la copie dans le presse-papiers. Ouvre une nouvelle session (ou fais `/clear`), colle, et tu repars à neuf à faible coût au lieu de réécrire tout le contexte.
- Une bande au-dessus du prompt : état du cache, minuterie keepwarm, jetons en entrée, lus dans le cache et en sortie pour le fil principal, coût de la session, prix du prochain tour, et ta limite de 5 heures quand ton forfait en fournit une.

**Panneau des agents**
- `/agents-panel` ouvre une carte en direct par subagent : nom, état, durée, modèle, tâche, jetons utilisés sur sa fenêtre de contexte, coût estimé. Chaque agent a son petit Claude en pixels, dans une couleur parmi huit.
- Le panneau s'ouvre tout seul la première fois qu'un agent tourne dans une session. Une ligne de résumé reste aussi dans la bande au-dessus du prompt tant que des agents tournent, au cas où ta surface ne dessine pas de panneau.

**Garde-collision**
- Avant `Edit`, `Write` ou `NotebookEdit`, il vérifie si une autre session a modifié ce fichier dans les 30 dernières minutes, ouverte ou depuis fermée. Si oui, il demande. C'est un avertissement, pas un verrou.
- Sans personne à qui demander (une exécution sans écran ou cédulée), il ne bloque jamais : il écrit une ligne dans la transcription et laisse passer la modification.

## Prérequis

Claude Code 2.1.330 ou plus récent (la version testée), dans le terminal, l'onglet Code de l'application de bureau, ou l'extension VS Code. La documentation ne liste aucun mod pour Cowork ni pour le chat de claude.ai : suppose qu'ils n'y font rien.

## Installation

```
/plugin install desk-mods --marketplace yannick-martel/claude-code-desk-mods
```

Choisis ensuite ta langue dans les réglages du plugin : `en` (par défaut) ou `fr`.

Ne l'installe pas à côté du mod cache-tax : les deux surveilleraient le même envoi et pingueraient deux fois. Si un autre plugin fournit déjà `/keepwarm`, celui-ci écrit un avertissement dans la transcription.

## Ce que ça coûte et ce que ça touche

- Les pings keepwarm utilisent ton modèle et tes jetons, et il n'a aucun plafond de dépense : il ping toutes les 50 minutes d'inactivité jusqu'à la fin de sa fenêtre. `/keepwarm` ouvre une fenêtre de 6 heures ; `/keepwarm 90m` te laisse choisir la durée. Choisis une fenêtre qui couvre le moment où tu comptes revenir. `/keepwarm off` l'arrête.
- Keepwarm s'arme aussi tout seul pour 3 heures quand tu paies malgré tout un envoi à froid, pour ne pas payer deux fois le même cache. `/keepwarm always` arme une fenêtre de 6 heures au début de chaque session.
- `/handoff` envoie jusqu'à environ 160 000 caractères de ta conversation récente (les plus anciens messages disponibles, tes messages récents, et tes appels d'outils avec leurs arguments et le début de leurs résultats) à Haiku, par ta propre session. Rien n'est envoyé ailleurs.
- Les mods ne font eux-mêmes aucun appel réseau et ne lancent aucun processus.
- Le garde-collision conserve un chemin de fichier, un identifiant de session et une heure dans le stockage du plugin. Les entrées de plus d'un jour sont supprimées. Le contenu des fichiers n'est jamais conservé.

## Limites

- Les prix viennent d'une grille tarifaire de septembre 2026. Les montants sont des estimations, pas ta facture. Mets la grille à jour dans `hooks/cache.ts` quand les prix changent.
- La fenêtre de cache d'un subagent peut être plus courte que celle de la session. Le garde-fou chiffre le fil principal.
- Le garde-collision ne voit que les sessions où ce plugin est chargé, et il ne distingue pas une session ouverte d'une session fermée depuis moins de 30 minutes.
- L'avertissement sur un autre `/keepwarm` ne marche que si cet autre plugin a enregistré sa commande avant le démarrage de celui-ci.
- Sur une surface qui n'a pas de place pour eux (certaines exécutions sans écran), le panneau et la bande ne s'affichent pas. Les commandes fonctionnent quand même.

## Crédits et licence

Le garde-fou du cache est une copie modifiée de cache-tax 2.2.1, de Karan Bansal (MIT). L'idée du handoff vient de Cache Keeper, dans le dépôt claude-code-mods de nateherkai. Celle du panneau vient des idées de mods de l'article de Stephen Smith sur les mods de Claude Code. Aucun code n'a été repris de ces deux sources.

MIT. Voir LICENSE et NOTICE.
