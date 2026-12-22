# Phase 1 — Droits et sécurité

## Périmètre du développement

- Le module js/permissions.js centralise les droits de l'application : Admin, Manutention Papier, comptes de service, Bobines.
- Admin seul : filtre À commander, propositions, demandes de réapprovisionnement, suivi, inventaire et modification des seuils. Les opérations sensibles nécessitent une session CouchDB vérifiée (simulation locale en test).
- Les comptes de service conservent leurs entrées, sorties, régularisations, niveaux de stock en lecture, exports de consommation et consultations autorisées. Manutention Papier conserve les destinations et la consultation multiservice, mais pas les droits de modification d'autres services.
- Bobines : accès au formulaire spécialisé par le compte Bobines ; consultation Admin dans l'historique.
- Aucun mot de passe n'est mémorisé par le code d'authentification. L'ancien cache est supprimé au chargement du futur code de production, pas en test (même origine web). Une session existante peut fonctionner hors ligne pendant huit heures après la dernière validation distante ; ouverture d'une nouvelle session hors ligne impossible. La session distante expirée exige une reconnexion.
- Les données affichées via les modèles HTML sont échappées ; les aperçus distants non conformes aux formats d'image attendus sont ignorés.
- Le format CSV de consommation reste inchangé.

## Tests

Exécuter depuis la racine : node --test tests/permissions.test.cjs

Recette manuelle (version test, mot de passe de démonstration test) : vérifier avec Admin, Manutention Papier, Achats Magasin, un compte de service et Bobines ; tester une entrée, une sortie, une régularisation, le filtre d'achat et l'export de consommation. Contrôler le tableau sur smartphone et sur ordinateur. Vérifier l'absence de passage vers le formulaire Bobines depuis un autre compte.

## Obligatoire avant production : frontière serveur

Les contrôles JavaScript ne constituent pas une garantie d'autorisation sur CouchDB. Le serveur n'est pas modifié dans cette phase : il faut examiner la configuration réelle de la base stocks sur un environnement de recette distinct avant tout déploiement.

1. Sauvegarder la configuration et les données, puis examiner _security, les comptes/rôles et les documents de conception existants. Éviter les accès anonymes et les rôles administrateur de serveur pour les utilisateurs métier.
2. Préparer et tester validate_doc_update : contrôler userCtx, les mutations des seuils, des demandes d'achat, des inventaires et des annulations, les comptes opérateurs et destinataires, ainsi que les suppressions de documents. Tenir compte des documents historiques et de l'ordre de réplication PouchDB des mouvements hors ligne. Ne pas déployer cette validation sans essais de réplication avec chaque rôle.
3. La base partagée permet aux membres de lire les documents. Isoler les données sensibles ou passer par un service qui impose les autorisations de lecture par service. Un simple filtre de réplication n'est pas une barrière d'accès.
4. Après validation de la migration d'authentification et déploiement, prévoir le renouvellement des mots de passe auparavant mémorisés sous forme réversible. Contrôler la durée des cookies et l'expiration de session réelle sur les terminaux.
5. Les conflits de stock, les écritures partielles et les incohérences d'annulation restent des travaux de phase 2.

Références : https://docs.couchdb.org/en/stable/ddocs/ddocs.html#validate-document-update-functions et https://docs.couchdb.org/en/stable/api/database/security.html
