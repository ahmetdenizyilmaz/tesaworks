# A small window for the live test of computer control: a field, a button that
# shows what the field holds, and a second window that the button opens.
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$form = New-Object Windows.Forms.Form -Property @{ Text = 'TesaWorks controller test'; Width = 420; Height = 240; StartPosition = 'Manual'; Location = New-Object Drawing.Point(80, 80); TopMost = $true }
$field = New-Object Windows.Forms.TextBox -Property @{ Left = 20; Top = 20; Width = 340; AccessibleName = 'Code' }
$send = New-Object Windows.Forms.Button -Property @{ Left = 20; Top = 60; Width = 120; Height = 32; Text = 'Send' }
$shown = New-Object Windows.Forms.Label -Property @{ Left = 20; Top = 110; Width = 360; Height = 40; Text = 'Nothing sent yet'; Font = New-Object Drawing.Font('Segoe UI', 14) }
$send.Add_Click({ $shown.Text = 'Received ' + $field.Text.Length + ' characters' })
$form.Controls.AddRange(@($field, $send, $shown))
# Never left behind, whatever happens to the test.
$timer = New-Object Windows.Forms.Timer -Property @{ Interval = 90000 }
$timer.Add_Tick({ $form.Close() })
$timer.Start()
[void]$form.ShowDialog()
