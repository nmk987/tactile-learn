face-api.js (vladmandic fork, MIT licence, see LICENSE) and its model weights, bundled so the camera features work fully offline:
nothing is loaded from a CDN and no video frame ever leaves the browser.

* tiny_face_detector_model      - "is a face here, and where?" (used by the optional presence greeting and by face sign-in)
* face_landmark_68_tiny_model   - 68 landmark points, used to align the face before recognition (face sign-in only)
* face_recognition_model        - turns an aligned face into a 128-number face print (face sign-in only; sign-in page, see FACE_LOGIN.md)

The expression, age/gender and SSD detector models are deliberately not included.
