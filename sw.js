// ==========================================================
// Service worker d'Omni-Transcripteur.
// Il met les fichiers de l'application en réserve (« cache ») pour
// qu'elle fonctionne hors ligne.
//
// Ce fichier doit rester à la racine du site : un service worker ne
// peut gérer que les pages de son dossier et des sous-dossiers.
// ==========================================================

// Source unique du numéro de version : changer self.VERSION_APP dans
// js/version.js met automatiquement à jour le cache et « À propos ».
importScripts("./js/version.js");
const VERSION_CACHE = `omni-transcripteur-app-${self.VERSION_APP}`;
const CACHE_PARTAGE = "omni-transcripteur-partage";

// Liste des fichiers à garder en réserve.
// Chemins relatifs : ils fonctionnent aussi dans le sous-dossier GitHub Pages.
// (Le gros fichier du moteur de calcul, ort-wasm-…wasm, et les modèles de
// voix du dossier modeles/ ne sont pas dans cette liste : ils sont
// téléchargés à part, avec reprise possible.)
const FICHIERS_APPLICATION = [
  "./",
  "./index.html",
  "./manifest.json",
  "./licences-tierces.txt",
  "./css/style.css",
  "./assets/logo-omni-systeme.webp",
  "./js/version.js",
  "./js/theme-initial.js",
  "./js/app.js",
  "./js/config.js",
  "./js/pwa/register-service-worker.js",
  "./js/pwa/install-button.js",
  "./js/pwa/partage.js",
  "./js/stockage/base-de-donnees.js",
  "./js/stockage/historique.js",
  "./js/stockage/profils-voix.js",
  "./js/stockage/reglages.js",
  "./js/stockage/tables.js",
  "./js/stockage/captures.js",
  "./js/audio/decoder-audio.js",
  "./js/audio/decoupage.js",
  "./js/audio/enregistreur.js",
  "./js/audio/lecteur-passage.js",
  "./js/audio/pretraitement.js",
  "./js/transcription/assemblage.js",
  "./js/transcription/client-moteur.js",
  "./js/transcription/erreurs.js",
  "./js/transcription/telechargement-reprise.js",
  "./js/transcription/transcrire-audio.js",
  "./js/transcription/worker.js",
  "./js/interface/carte-historique.js",
  "./js/interface/carte-jdr.js",
  "./js/interface/carte-profils.js",
  "./js/interface/fenetre-consentement.js",
  "./js/interface/fenetres.js",
  "./js/interface/liste-captures.js",
  "./js/interface/carte-modele.js",
  "./js/interface/carte-resultat.js",
  "./js/interface/carte-transcription.js",
  "./js/interface/edition-intervenants.js",
  "./js/interface/messages.js",
  "./js/interface/reglages.js",
  "./js/interface/zone-intervenants.js",
  "./js/voix/analyse-voix.js",
  "./js/voix/attribution.js",
  "./js/voix/chronologie.js",
  "./js/voix/diariser-audio.js",
  "./js/voix/regroupement.js",
  "./js/capture/compatibilite.js",
  "./js/capture/export-wav.js",
  "./js/capture/piste-audio.js",
  "./js/capture/processeur-capture.js",
  "./js/capture/session-capture.js",
  "./js/capture/transcrire-capture.js",
  "./js/capture/transcrire-multipiste.js",
  "./js/outils/anti-veille.js",
  "./js/outils/edition-texte.js",
  "./js/outils/export-texte.js",
  "./js/outils/format.js",
  "./vendor/transformers/transformers.min.js",
  "./vendor/transformers/ort-wasm-simd-threaded.asyncify.mjs",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/maskable-192.png",
  "./icons/maskable-512.png",
];

// 1) Installation : on télécharge et range tous les fichiers.
//    Volontairement, PAS de self.skipWaiting() ici : une nouvelle version
//    attend que l'utilisateur touche « Mettre à jour » (voir le message
//    « activer » plus bas). Rien ne change par surprise, et jamais pendant
//    un enregistrement. Seule exception, fixée par le navigateur : si
//    l'application est complètement fermée, la nouvelle version est là à la
//    prochaine ouverture.
self.addEventListener("install", (evenement) => {
  evenement.waitUntil(
    caches
      .open(VERSION_CACHE)
      .then((cache) => cache.addAll(FICHIERS_APPLICATION))
  );
});

// L'utilisateur a touché « Mettre à jour » : cette version prend le relais.
// La page le remarque (événement « controllerchange ») et se recharge.
self.addEventListener("message", (evenement) => {
  if (evenement.data && evenement.data.type === "activer") self.skipWaiting();
});

// 2) Activation : on supprime les réserves des anciennes versions de
//    l'application, y compris celles de l'époque où elle s'appelait
//    « Transcriptor » (mais pas le moteur de calcul ni les modèles, qui
//    gardent exprès leur ancien nom « transcriptor-moteur-… » pour ne pas
//    être retéléchargés)
self.addEventListener("activate", (evenement) => {
  evenement.waitUntil(
    caches
      .keys()
      .then((noms) =>
        Promise.all(
          noms
            .filter(
              (nom) =>
                (nom.startsWith("omni-transcripteur-") || nom.startsWith("transcriptor-")) &&
                !nom.startsWith("transcriptor-moteur-") &&
                nom !== CACHE_PARTAGE
            )
            .filter((nom) => nom !== VERSION_CACHE)
            .map((nom) => caches.delete(nom))
        )
      )
      // Prend le contrôle des pages déjà ouvertes
      .then(() => self.clients.claim())
  );
});

// 3) Chaque fois que la page demande un fichier :
//    on le sert depuis la réserve s'il y est, sinon on va sur internet.
self.addEventListener("fetch", (evenement) => {
  const requete = evenement.request;
  const url = new URL(requete.url);

  // Partage Android (Web Share Target) : une autre application envoie un fichier audio en POST.
  // On le met de côté dans un cache local puis on redirige vers la page d'accueil.
  if (requete.method === "POST" && url.origin === self.location.origin && url.searchParams.get("partage") === "1") {
    evenement.respondWith(recevoirPartage(requete));
    return;
  }

  // On ne s'occupe que des fichiers de notre propre site.
  // (Les modèles, sur Hugging Face, sont gérés par le Web Worker.)
  if (requete.method !== "GET" || url.origin !== self.location.origin) {
    return;
  }

  evenement.respondWith(
    // Les demandes partielles (« Range ») vont directement sur internet
    (requete.headers.has("range") ? Promise.resolve(undefined) : caches.match(requete, { ignoreSearch: true }))
      .then((reponseEnReserve) => {
        if (reponseEnReserve) {
          return reponseEnReserve;
        }
        return fetch(requete).catch(() => {
          // Hors ligne et page introuvable : on affiche la page d'accueil
          if (requete.mode === "navigate") {
            return caches.match("./index.html");
          }
          return Response.error();
        });
      })
      .then(ajouterEnTetesIsolation)
  );
});

// Enregistre le fichier partagé dans un cache dédié et redirige en GET (303)
async function recevoirPartage(requete) {
  try {
    const formulaire = await requete.formData();
    const fichier = formulaire.get("audio");
    if (fichier && typeof fichier.arrayBuffer === "function" && fichier.size > 0) {
      const cache = await caches.open(CACHE_PARTAGE);
      const nom = encodeURIComponent(fichier.name || "Audio partagé");
      await cache.put(
        "./partage-audio",
        new Response(fichier, {
          headers: {
            "content-type": fichier.type || "application/octet-stream",
            "x-nom-fichier": nom,
          },
        })
      );
      return Response.redirect("./?partage=recu", 303);
    }
  } catch (erreur) {
    console.error("Réception du fichier partagé impossible :", erreur);
  }
  return Response.redirect("./", 303);
}

// Ajoute les en-têtes COOP/COEP qui activent le calcul multi-cœurs.
// GitHub Pages ne permet pas de les régler : le service worker s'en charge.
function ajouterEnTetesIsolation(reponse) {
  if (!reponse || reponse.status === 0 || reponse.type === "opaque") {
    return reponse;
  }
  const entetes = new Headers(reponse.headers);
  entetes.set("Cross-Origin-Opener-Policy", "same-origin");
  entetes.set("Cross-Origin-Embedder-Policy", "require-corp");
  return new Response(reponse.body, {
    status: reponse.status,
    statusText: reponse.statusText,
    headers: entetes,
  });
}
