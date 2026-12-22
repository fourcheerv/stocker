# Phase 2 — Fiabilité des mouvements de stock

## Fonctionnement

- CouchDB est la référence commune en production. En recette locale, PouchDB sert de référence, sans accès à la base réelle ni envoi de mail réel.
- Chaque saisie reçoit un identifiant unique, conservé dans une file PouchDB locale distincte de la base synchronisée. La file est présentée par compte et reprise sur une session valide (reconnexion, réouverture, contrôle périodique tant que la page est visible, ou bouton de reprise).
- Le montant d'une sortie ou d'une entrée est appliqué au dernier état de référence. Une écriture normale avec la révision `_rev` doit réussir ; en cas de conflit 409, le calcul est refait. Le stock négatif est refusé.
- L'état et le marqueur complet du mouvement sont écrits ensemble. Le journal est créé sous le même identifiant stable, puis le marqueur est retiré. Une panne entre ces étapes n'autorise jamais un deuxième débit/crédit. Ce journal peut être terminé par une autre session officielle sans changer son contenu.
- Les états de stock et nouveaux journaux ne sont plus poussés par réplication depuis le cache. Les lectures continuent à être répliquées. Les conflits anciens ne sont pas résolus automatiquement.
- Un comptage physique périmé est refusé, même si le stock est revenu à la même quantité. Inventaires, annulations et modifications des seuils nécessitent une référence fraîche. Annulation impossible si un comptage ultérieur a eu lieu ou si une réception est déjà associée à une commande.
- Les droits et le format CSV de la phase 1 restent inchangés. Le filtre « À commander » et les paramètres d'achat restent réservés au compte Admin.
- Les nouveaux identifiants de journal ne sont plus des dates ISO : utiliser `date_sortie` pour la date de saisie et `created_at` pour la date de validation. Les anciens journaux restent lisibles. La clé de produit existante est conservée (pas de changement de périmètre magasin dans cette phase).

## Saisies en attente

Le mouvement figure dans la file et ne devient pas un mouvement confirmé tant que la synchronisation n'a pas terminé le journal. Ne pas ressaisir une opération en attente. Un refus métier reste affiché pour contrôle. L'abandon d'un refus déterministe n'est proposé qu'avec verrou local inter-onglets et vérification de l'absence de journal sur la référence.

Les opérations non reçues par CouchDB dépendent du stockage de l'appareil : ne pas effacer les données du navigateur, désinstaller l'application ni perdre l'appareil lorsqu'il reste des saisies. Un autre appareil ne peut pas les récupérer. L'authentification hors ligne conserve les limites de la phase 1. Le redémarrage complet de la PWA hors connexion reste à vérifier : la file ne garantit pas à elle seule le chargement de la page.

## Contrôles automatisés

Depuis la racine : `node --test tests/*.test.cjs`. Les tests emploient un simulacre de MVCC (_rev, 409, pannes avant/après écriture), pas un serveur CouchDB réel. Ils couvrent les sorties simultanées, le stock négatif, la reprise des écritures partielles, les doublons, les corrections concurrentes, les annulations, la file par compte, la reprise hors ligne, et les droits de la phase 1.

## Recette sur develop

1. Utiliser le produit test 999999, jamais un produit réel. Vérifier la connexion de différents comptes et l'absence des fonctions achat chez les non-Admin.
2. Initialiser un stock de 100 et effectuer des sorties de 20 puis 30 : stock 50, deux lignes de journal.
3. Tester une entrée de 10 et une sortie de 5, puis un inventaire physique. Vérifier que l'annulation d'un mouvement antérieur au comptage est refusée.
4. Vérifier les exports CSV, les filtres par date et par service, et les bobines. Les tests de droits existants doivent rester verts.
5. Le mode recette sur GitHub Pages reste local : il ne permet pas de reproduire un véritable conflit entre deux appareils ni une panne de la base distante. Pour cela, utiliser une instance CouchDB de préproduction isolée, avec des comptes de test distincts et les mêmes règles que la production.

## Conditions impératives avant main

- Sauvegarder la base réelle, exporter les états et journaux et disposer d'une procédure de restauration.
- Organiser une fenêtre de bascule sans saisie, terminer toutes les anciennes synchronisations et inventorier les conflits existants. Un ancien navigateur/PWA en cache pourrait encore répliquer un état complet : déployer la nouvelle version sur **tous** les appareils avant reprise des écritures. Vérifier la portée et l'actualisation du service worker, y compris au redémarrage hors ligne.
- Vérifier les règles CouchDB côté serveur (`_security`, `validate_doc_update`, rôles, identité réelle) ; elles doivent interdire les écritures hors protocole et l'usurpation des comptes, et n'autoriser la reprise du marqueur que pour le journal exact déjà enregistré. Les contrôles JavaScript ne constituent pas une frontière de sécurité.
- Vérifier que les intégrations externes n'interprètent pas le nouvel identifiant comme une date. Confirmer la compatibilité des données existantes.
- Sur la base de préproduction : deux appareils (100 → sorties concurrentes 20 et 30 → 50), coupure réseau puis reprise avec le même compte, quantité insuffisante, reprise après perte de réponse de CouchDB, correction physique concurrente. Tester aussi les commandes et les droits réels de la base. Ne pas fusionner dans main tant que ces vérifications n'ont pas réussi.
- Les demandes d'achat et l'idempotence de l'envoi du mail restent un chantier distinct ; ne pas assimiler le journal de stock à une confirmation d'envoi de mail.

Références : [CouchDB — conflits](https://docs.couchdb.org/en/stable/replication/conflicts.html) ; [PouchDB — API sync](https://pouchdb.com/api.html#sync).
