package oramahost

import "encoding/json"

// A FILE'S NAME RIDES IN THE SEALED BODY, NEVER IN THE METADATA. A message's `metadata` is plaintext the server stores and puts on the
// conversation's events; protocol lists what of an attachment may be read
// there (its content ids, size, type, dimensions), and its name is not on the
// list — "passport_scan_<name>.pdf" is content. The client carries the name
// inside the sealed body (`name`, src/data/crypto/v2/messageBody.ts) and strips
// it from the descriptors it sends (wireDescriptorOf); a descriptor that still
// names it is refused, so no client puts a name where the server keeps it.

// AttachmentNameProblem says what is wrong when an attachment descriptor of the
// message's `metadata` names its file (`file_name`, or `filename` in its own
// `metadata`), or "" when none does. Metadata that is not the shape
// AttachmentsIn reads is that function's to refuse: here it is no problem.
func AttachmentNameProblem(metadata string) string {
	var meta struct {
		Attachments []map[string]json.RawMessage `json:"attachments"`
	}
	if json.Unmarshal([]byte(metadata), &meta) != nil {
		return ""
	}
	for _, a := range meta.Attachments {
		if _, named := a["file_name"]; named {
			return "an attachment's file name belongs in the sealed body"
		}
		var display map[string]json.RawMessage
		if raw, ok := a["metadata"]; ok && json.Unmarshal(raw, &display) == nil {
			if _, named := display["filename"]; named {
				return "an attachment's file name belongs in the sealed body"
			}
		}
	}
	return ""
}
