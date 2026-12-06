//go:build !wasip1

package oramahost

import "testing"

func TestAttachmentNameProblem_whenADescriptorNamesItsFile_thenRefused(t *testing.T) {
	for name, metadata := range map[string]string{
		"file_name":         `{"attachments":[{"attachment_id":"a-1","file_name":"passport.pdf"}]}`,
		"metadata.filename": `{"attachments":[{"attachment_id":"a-1","metadata":{"filename":"passport.pdf"}}]}`,
		"the second of two": `{"attachments":[{"attachment_id":"a-1"},{"attachment_id":"a-2","file_name":"x"}]}`,
	} {
		if AttachmentNameProblem(metadata) == "" {
			t.Errorf("%s: a name in the plaintext metadata must be refused", name)
		}
	}
}

func TestAttachmentNameProblem_whenNoDescriptorNamesItsFile_thenNoProblem(t *testing.T) {
	for _, metadata := range []string{
		``,
		`{}`,
		`{"reply_to":"m-1"}`,
		`{"attachments":[{"attachment_id":"a-1","mime_type":"image/png","metadata":{"width":3}}]}`,
	} {
		if p := AttachmentNameProblem(metadata); p != "" {
			t.Errorf("%s: no name, no problem; got %q", metadata, p)
		}
	}
}
