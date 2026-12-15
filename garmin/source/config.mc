import Toybox.Lang;

// Exactly one of these survives the build: monkey.jungle excludes :local, local.jungle excludes
// :production.
(:production)
module Config {
    const BASE_URL = "https://chaptify.app";
}

(:local)
module Config {
    const BASE_URL = "http://localhost:3000";
}
