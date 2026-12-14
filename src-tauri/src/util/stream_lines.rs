/// HTTP chunks may split a Unicode scalar. Decode only at a newline or EOF.
#[derive(Default)]
pub(crate) struct StreamLines(Vec<u8>);

impl StreamLines {
    pub(crate) fn pending_bytes(&self) -> usize {
        self.0.len()
    }

    pub(crate) fn push(&mut self, bytes: &[u8]) -> Vec<String> {
        let mut lines = Vec::new();
        for part in bytes.split_inclusive(|&b| b == b'\n') {
            self.0.extend_from_slice(part);
            if part.last() == Some(&b'\n') {
                self.0.pop();
                lines.push(String::from_utf8_lossy(&self.0).into_owned());
                self.0.clear();
            }
        }
        lines
    }

    pub(crate) fn finish(self) -> String {
        String::from_utf8_lossy(&self.0).into_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_every_byte_boundary_including_crlf_and_final_line() {
        let sample = "data: ışık, yağmur 🧪\r\n\nson 🌤";
        for split in 0..=sample.len() {
            let (a, b) = sample.as_bytes().split_at(split);
            let mut input = StreamLines::default();
            let mut lines = input.push(a);
            lines.extend(input.push(b));
            assert_eq!(lines, ["data: ışık, yağmur 🧪\r", ""]);
            assert_eq!(input.finish(), "son 🌤");
        }
    }
}
